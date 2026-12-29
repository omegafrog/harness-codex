// Strategic design has its own documents: CONTEXT-MAP.md holds the subdomains, the contexts and which context owns each BIZ, and
// docs/specs/<plan-set-id>/diagrams/events/*.puml holds the event flow, and CONTEXT.md the terms. requirements.md holds business requirements only. Older plan
// sets keep those sections in requirements.md; they read unchanged, and the run that changes such a document moves them out.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBizList, readContextAllocation } from './domain-model-gate.mjs';
import { documentDraftRoot } from './stage-documents.mjs';
import { withoutRuleLinks } from './requirements-layout.mjs';
import { withoutHistory } from './requirements-review.mjs';
import { clean, isBlank, parseTables, rowCells } from './structure-model.mjs';

export const CONTEXT_MAP = 'CONTEXT-MAP.md';
export const GLOSSARY = 'CONTEXT.md';
const HEADING = '## 서브도메인';
const TERMS = /^##[ \t]+3\.[ \t]*용어/;
const COLUMNS = ['요구사항', 'SD', '이름', '업무 범위', '포함 업무', '분류', '근거', '상태'];
const FORMER_POINTER = '- 경계와 업무 흐름: [CONTEXT-MAP.md](../../../CONTEXT-MAP.md), [이벤트 그림](diagrams/events/)';
const POINTER = '- 경계, 업무 흐름, 용어: [CONTEXT-MAP.md](../../../CONTEXT-MAP.md), [이벤트 그림](diagrams/events/), [CONTEXT.md](../../../CONTEXT.md)';
const specOf = (planSetId) => `docs/specs/${planSetId}/`;
const has = (table, ...columns) => columns.every((column) => table.header.includes(column));
const cell = (value) => String(value ?? '').replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|').trim() || '-';
const rowLine = (cells) => `| ${cells.map(cell).join(' | ')} |`;

// SD and BIZ ids are local to a plan set, so every row names its requirements document.
export const subdomainRows = (contextMap, planSetId) => parseTables(contextMap ?? '').filter((table) => has(table, '요구사항', 'SD', '포함 업무'))
  .flatMap((table) => table.rows).filter((row) => planSetId && clean(row['요구사항']).includes(specOf(planSetId)));

const ownSubdomains = (requirements) => parseTables(requirements ?? '').filter((table) => has(table, 'SD', '포함 업무', '분류')).flatMap((table) => table.rows);
const ownContexts = (requirements) => parseTables(requirements ?? '').filter((table) => has(table, 'BC', '포함 SD·BIZ')).flatMap((table) => table.rows);
// An older document that still holds its own subdomain or context table.
export const holdsStrategy = (requirements) => ownSubdomains(requirements).length > 0 || ownContexts(requirements).length > 0;

// What the user's requirements approval covers. The boundaries of a separated document are read from CONTEXT-MAP.md and approved with it;
// a document that still holds them is its own complete text, so approvals given before the separation stay valid.
export function approvalText(requirements, contextMap, planSetId) {
  if (typeof requirements !== 'string' || holdsStrategy(requirements)) return requirements;
  const rows = subdomainRows(contextMap, planSetId);
  if (!rows.length) return requirements;
  const { contexts } = readContextAllocation('', contextMap, planSetId);
  const boundaries = {
    subdomains: rows.map((row) => [...['SD', '이름', '업무 범위', '분류'].map((column) => clean(row[column])), parseBizList(row['포함 업무']).ids.sort()]).sort(([a], [b]) => (a < b ? -1 : 1)),
    contexts: [...contexts].map(([id, biz]) => [id, [...biz].sort()]).sort(([a], [b]) => (a < b ? -1 : 1)),
  };
  return `${requirements}\n${JSON.stringify(boundaries)}`;
}

// ---- moving the sections out of an older requirements.md ----------------------------------------------------------------------

const openHotspot = (requirements) => parseTables(requirements).filter((table) => has(table, 'HS', '상태')).some((table) => table.rows.some((row) => clean(row['상태']) !== '해결'));
const purposes = (lines) => {
  const found = new Set();
  let biz = null;
  for (const line of lines) {
    if (/^#{1,3}[ \t]/.test(line)) biz = /^###[ \t]+(BIZ-\d+)\b/.exec(line)?.[1] ?? null;
    else if (biz && /^- 업무 목적[ \t]*[:：][ \t]*\S/.test(line)) found.add(biz);
  }
  return found;
};

// requirements.md with business requirements only: no change history, no subdomain, context, event and term sections, no resolved hotspots, and no
// `시작 조건`·`응답` next to the `업무 목적` that says the same. Idempotent; a current document comes back unchanged.
export function bareRequirements(requirements) {
  if (typeof requirements !== 'string') return requirements;
  const text = withoutHistory(requirements).split('\n').map((line) => (line === FORMER_POINTER ? POINTER : line)).join('\n');
  const lines = text.split('\n'), withPurpose = purposes(lines), keepHotspots = openHotspot(text);
  const out = [];
  let level = 0, field = false, biz = null, fence = false, dropped = false;
  for (const line of lines) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      field = false;
      if (level && heading[1].length <= level) level = 0;
      biz = heading[1].length <= 3 ? /^BIZ-\d+\b/.exec(heading[2])?.[0] ?? null : biz;
      if (!level && (/^##[ \t]+1\.[ \t]*서브도메인/.test(line) || /^##[ \t]+4\.[ \t]*서브도메인 간 이벤트/.test(line) || TERMS.test(line) || /^###[ \t]+1\.\d/.test(line)
        || !keepHotspots && /^##[ \t]+5\.[ \t]*hotspot/i.test(line))) level = heading[1].length;
    } else if (!fence && !level) {
      if (biz && (/^- 이벤트 흐름[ \t]*[:：]/.test(line) || withPurpose.has(biz) && /^- (?:시작 조건|응답)[ \t]*[:：]/.test(line))) field = true;
      else if (field && line.trim() && !/^(?:\s|\|)/.test(line)) field = false;
    }
    if (level || field) { dropped = true; continue; }
    out.push(line);
  }
  if (!dropped) return text;
  // One blank line where a section was, and before the next heading.
  let quoted = false;
  const tidy = out.flatMap((line, index) => {
    if (/^[ \t]*(?:```|~~~)/.test(line)) quoted = !quoted;
    if (quoted) return [line];
    if (!line.trim() && index && !out[index - 1].trim()) return [];
    return /^#{1,6}[ \t]/.test(line) && index && out[index - 1].trim() ? ['', line] : [line];
  });
  const state = tidy.findIndex((line) => /^- 상태[ \t]*[:：]/.test(line));
  if (state >= 0 && !tidy.some((line) => line.includes('(../../../CONTEXT-MAP.md)'))) tidy.splice(state + 1, 0, POINTER);
  return tidy.join('\n');
}

// requirements.json without the fields bareRequirements drops from the rendered text.
export function bareItems(json, requirements) {
  if (!Array.isArray(json?.items)) return json;
  const withPurpose = purposes(String(requirements ?? '').split('\n'));
  return { ...json, items: json.items.map((item) => {
    if (!withPurpose.has(item?.id)) return item;
    const { trigger, response, ...rest } = item;
    return rest;
  }) };
}

// A reason without its source. The agent's own choice stays marked: the approval request lists it as decided without asking.
const AGENT_SOURCE = '요청 해석(에이전트 제안)';
const bareReason = (value) => {
  const reason = String(value ?? '').replace(/[ \t]*[—–-]+[ \t]*출처[ \t]*[:：].*$/, '').trim();
  return String(value ?? '').includes(AGENT_SOURCE) && !reason.includes(AGENT_SOURCE) ? `${reason} (${AGENT_SOURCE})` : reason;
};

// CONTEXT-MAP.md with the subdomains, the context of each BIZ and the reason of each boundary that `requirements` (with its review records) still holds.
// Rows the map already has for the plan set win.
export function convertContextMap(contextMap, requirements, planSetId) {
  const own = ownSubdomains(requirements);
  if (!own.length || subdomainRows(contextMap, planSetId).length) return contextMap;
  const { contexts } = readContextAllocation(requirements);
  const rows = own.map((row) => {
    const biz = parseBizList(row['포함 업무']).ids;
    const placed = [...contexts].map(([id, ids]) => [id, biz.filter((item) => ids.includes(item))]).filter(([, ids]) => ids.length);
    const rest = biz.filter((item) => !placed.some(([, ids]) => ids.includes(item)));
    return rowLine([`${specOf(planSetId)}requirements.md`, row.SD, row['이름'], row['업무 범위'], [...placed.map(([id, ids]) => `${id}(${ids.join(', ')})`), ...rest].join(', '), row['분류'], bareReason(row['근거']), row['상태']]);
  });
  const lines = withBoundaryReasons(String(contextMap ?? '# 컨텍스트 맵\n').trimEnd().split('\n'), requirements, planSetId);
  const header = lines.findIndex((line) => line.startsWith('|') && COLUMNS.every((column) => rowCells(line).map(clean).includes(column)));
  if (header >= 0) lines.splice(header + 2, 0, ...rows);
  else {
    const relations = lines.findIndex((line) => /^##[ \t]+3\./.test(line));
    const section = [HEADING, '', rowLine(COLUMNS), `|${'---|'.repeat(COLUMNS.length)}`, ...rows];
    if (relations >= 0) lines.splice(relations, 0, ...section, ''); else lines.push('', ...section);
  }
  return `${lines.join('\n')}\n`;
}

// The context table gains the reason of each boundary, and drops the BIZ column that the subdomain table replaces.
function withBoundaryReasons(lines, requirements, planSetId) {
  const reasons = new Map(ownContexts(requirements).map((row) => [clean(row.BC).split(/[\s(]/)[0], bareReason(row['근거'])]));
  const at = lines.findIndex((line) => line.startsWith('|') && rowCells(line).includes('Context ID'));
  if (at < 0) return lines;
  let end = at;
  while (end < lines.length && lines[end].startsWith('|')) end += 1;
  const header = rowCells(lines[at]), body = lines.slice(at + 2, end).map(rowCells);
  if (body.some((cells) => cells.length !== header.length)) return lines;
  const id = header.indexOf('Context ID'), source = header.indexOf('출처'), biz = header.indexOf('포함 SD·BIZ');
  const reasonAt = header.indexOf('경계 이유');
  const reasonOf = (cells) => reasons.get(clean(cells[id])) ?? '-';
  // Another plan set's allocation is not ours to drop.
  const drop = biz >= 0 && body.every((cells) => !/\b(?:SD|BIZ)-\d/.test(cells[biz]) || clean(cells[source] ?? '') === `${specOf(planSetId)}requirements.md`);
  const change = (cells, reason) => {
    const next = [...cells];
    if (reasonAt >= 0) { if (isBlank(next[reasonAt])) next[reasonAt] = reason; } else next.push(reason);
    return drop ? next.filter((_, index) => index !== biz) : next;
  };
  const table = [rowLine(change(header, '경계 이유')), `|${'---|'.repeat(change(header, '').length)}`, ...body.map((cells) => rowLine(change(cells, reasonOf(cells))))];
  return [...lines.slice(0, at), ...table, ...lines.slice(end)];
}

// ---- the completion check ------------------------------------------------------------------------------------------------------

const squash = (value) => clean(value).replace(/\\n|[\s"]/g, '');

// What the event tables of an older requirements.md say and the diagrams do not: the sentences that moving would lose.
export function missingFromDiagrams(requirements, diagrams) {
  // A PlantUML comment is not drawn.
  const shown = (text) => squash(text.replace(/^[ \t]*'.*$/gm, ''));
  const drawn = shown(Object.values(diagrams).join('\n')), crossed = shown(diagrams['cross-subdomain.events.puml'] ?? '');
  const missing = [];
  const need = (value, text, where) => { if (!isBlank(value) && !text.includes(squash(value))) missing.push(`${where}: ${clean(value)}`); };
  for (const table of parseTables(requirements ?? '').filter((item) => item.header.includes('도메인 이벤트'))) {
    for (const row of table.rows) {
      if ('발생 SD' in row) for (const column of ['도메인 이벤트', '받는 쪽 반응']) need(row[column], crossed, `cross-subdomain ${clean(row['발생 SD'])}→${clean(row['받는 SD'])} ${column}`);
      else for (const column of ['명령', '도메인 이벤트', '정책']) need(row[column], drawn, `${clean(row['이벤트 ID']) || '이벤트'} ${column}`);
    }
  }
  return [...new Set(missing)];
}

// The terms of an older requirements.md that have no entry of their own in CONTEXT.md: removing the table would lose them.
export function missingFromGlossary(requirements, glossary) {
  const lines = String(requirements ?? '').split('\n'), start = lines.findIndex((line) => TERMS.test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && /^##?[ \t]/.test(line));
  const terms = parseTables(lines.slice(start + 1, end < 0 ? lines.length : end).join('\n')).filter((table) => has(table, '용어', '뜻')).flatMap((table) => table.rows.map((row) => clean(row['용어'])));
  // An entry starts its line with the term, whatever list, heading or table shape the project uses; the scope in brackets may differ.
  const entries = String(glossary ?? '').split('\n').map((line) => line.replace(/^[\s|>#*`-]+/, '').normalize('NFC'));
  const named = (term) => entries.some((line) => line.startsWith(term) && !/^[\p{L}\p{N}]/u.test(line.slice(term.length)));
  return terms.filter((term) => !isBlank(term) && !named(term.replace(/[ \t]*\([^)]*\)[ \t]*$/, '').normalize('NFC')));
}

// Errors of a changed requirements document at completion: every BIZ has one context in CONTEXT-MAP.md, the diagrams hold every event, and
// CONTEXT.md every term, also of a table the run already took out of the `committed` text.
export function strategyErrors({ requirements, contextMap, diagrams, planSetId, business, glossary = '', committed = null }) {
  if (!business.length) return [];
  const errors = [];
  const map = convertContextMap(contextMap, requirements, planSetId);
  const { contexts } = readContextAllocation('', map, planSetId);
  const owners = (id) => [...contexts].filter(([, ids]) => ids.includes(id)).map(([context]) => context);
  const wrong = business.filter((id) => owners(id).length !== 1);
  if (wrong.length) errors.push({ code: 'BIZ_CONTEXT_MISSING', id: wrong.join(', '), path: CONTEXT_MAP, message: `${CONTEXT_MAP} must place each BIZ in exactly one context, but ${wrong.map((id) => `${id} has ${owners(id).join(' and ') || 'none'}`).join('; ')}. In \`${HEADING}\`, the rows of ${specOf(planSetId)}requirements.md list the BIZ per context in \`포함 업무\`, for example \`community(BIZ-01, BIZ-02), moderation(BIZ-03)\`.` });
  const missing = missingFromDiagrams(requirements, diagrams);
  if (missing.length) errors.push({ code: 'EVENTS_NOT_IN_DIAGRAM', path: `${specOf(planSetId)}diagrams/events`, message: `The event tables leave requirements.md when this run completes, and ${specOf(planSetId)}diagrams/events does not say these ${missing.length} entries of them yet:\n${missing.map((item) => `- ${item}`).join('\n')}\nWrite each into its SD-xx.events.puml (or cross-subdomain.events.puml) with these words, fix a step or lane the table no longer supports, and check the syntax.` });
  const terms = [...new Set([requirements, committed].flatMap((text) => missingFromGlossary(text, glossary)))];
  if (terms.length) errors.push({ code: 'TERMS_NOT_IN_CONTEXT', id: terms.join(', '), path: GLOSSARY, message: `Terms belong to ${GLOSSARY} only, and the \`## 3. 용어\` table leaves requirements.md when this run completes. ${GLOSSARY} has no entry yet for: ${terms.join(', ')}. Add each with its meaning and forbidden words in the format ${GLOSSARY} already uses, and name ${GLOSSARY} in the artifacts.` });
  return errors;
}

const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

// The event diagrams of the plan set, a stage's drafts over the published ones: { file name: text }.
export function readEventDiagrams(root, planSetId, draftRoot = null) {
  const found = {};
  for (const base of [root, draftRoot].filter(Boolean)) {
    const directory = join(base, specOf(planSetId), 'diagrams/events');
    for (const name of existsSync(directory) ? readdirSync(directory).filter((item) => item.endsWith('.puml')).sort() : []) found[name] = readText(join(directory, name)) ?? '';
  }
  return found;
}

// Where the SD, EVT, POL and TRN ids of a separated document are defined: its map rows and its diagrams.
export function strategicText(root, planSetId, draftExecutionId = null) {
  const draftRoot = draftExecutionId ? documentDraftRoot(root, draftExecutionId) : null;
  const contextMap = (draftRoot ? readText(join(draftRoot, CONTEXT_MAP)) : null) ?? readText(join(root, CONTEXT_MAP));
  return [...subdomainRows(contextMap, planSetId).map((row) => Object.values(row).join(' ')), ...Object.values(readEventDiagrams(root, planSetId, draftRoot))].join('\n');
}

// The same check on a workspace. `requirements` is the text of requirements.md the stage wrote; a document equal to the committed one owes nothing.
export function workspaceStrategyErrors({ root, planSetId, requirements, business, draftExecutionId = null, draftRoot = draftExecutionId ? documentDraftRoot(root, draftExecutionId) : null }) {
  let committed = null;
  try { committed = execFileSync('git', ['show', `HEAD:${specOf(planSetId)}requirements.md`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); } catch { /* not committed yet */ }
  if (withoutRuleLinks(committed) === withoutRuleLinks(requirements)) return [];
  const project = (name) => (draftRoot ? readText(join(draftRoot, name)) : null) ?? readText(join(root, name));
  return strategyErrors({ requirements, committed, contextMap: project(CONTEXT_MAP), glossary: project(GLOSSARY), diagrams: readEventDiagrams(root, planSetId, draftRoot), planSetId, business });
}
