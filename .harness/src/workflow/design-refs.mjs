// A ticket names the design rows it implements in `## 설계 참조` instead of copying them; this module reads those
// references and resolves them against the current tactical-design.md and data.md. It reads table cells and ids only.
//
// One reference per bullet line (backticks and a trailing ` — note` are ignored):
//   - AS-14                 rows keyed by that Application Service id (first cell `AS-14` or `AS-14 <name>`), and data architecture decisions of data.md whose `대상` cites it
//   - 인터페이스 SearchPort   rows whose `인터페이스` column is that name, and stored states of data.md whose `저장 인터페이스` lists it
//   - 규칙 INV-35            rows of `규칙 책임` tables that cite that id
//   - 경계 <BC name>         context-boundary rows (a table under a `경계`/`의존 방향` heading, or a bullet there) naming that counterpart
import { cellsOf, compact, isSeparator, tableBlocks, withoutFences } from './plan-set-structure.mjs';
import { dataDecisions, decisionLines } from './data-decisions.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const SECTION = /^##\s+설계 참조[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m;
const AS_REF = /^AS-\d+$/;
const RULE_REF = /^규칙\s+([A-Za-z]+-\d+)$/;

export const hasDesignReferences = (body = '') => SECTION.test(withoutFences(body));

// A reference is read without its spelling: backticks, a trailing parenthesized gloss, case and spacing of the id words.
export function normalizeRef(raw = '') {
  const ref = raw.replace(/`/g, '').replace(/\s*[(（][^)）]*[)）]\s*$/, '').replace(/\s+/g, ' ').trim();
  const service = /^as[-\s]?(\d+)$/i.exec(ref);
  if (service) return `AS-${service[1]}`;
  const rule = /^규칙\s+([A-Za-z]+)[-\s]?(\d+)$/.exec(ref);
  if (rule) return `규칙 ${rule[1].toUpperCase()}-${rule[2]}`;
  const name = /^인터페이스\s*(.+)$/.exec(ref);
  if (name) return `인터페이스 ${name[1].trim()}`;
  return ref;
}

// Appends `- AS-nn` lines to the `## 설계 참조` section for the ids it lacks; returns the new body or null when nothing is missing.
export function addMissingReferences(body, ids = []) {
  const refs = parseDesignRefs(body);
  const missing = ids.filter((id) => !refs?.includes(id));
  if (!refs || !missing.length) return null;
  const lines = body.split('\n');
  const start = lines.findIndex((line) => /^##\s+설계 참조/.test(line));
  let end = lines.findIndex((line, at) => at > start && /^##\s/.test(line));
  if (end < 0) end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end -= 1;
  lines.splice(end, 0, ...missing.map((id) => `- ${id}`));
  return lines.join('\n');
}

// The references of a ticket, or null when it has no `## 설계 참조` section.
export function parseDesignRefs(body = '') {
  const section = SECTION.exec(withoutFences(body))?.[1];
  if (section === undefined) return null;
  return [...new Set(section.split('\n').flatMap((line) => {
    const item = /^\s*[-*]\s+(.+)$/.exec(line)?.[1];
    if (!item) return [];
    const ref = normalizeRef(item.split(/\s+[—–]\s+/)[0]);
    return ref ? [ref] : [];
  }))];
}

const tokenIn = (cell, id) => new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`).test(cell);

// Rows of one document as { heading, header_row, headers, rows } blocks plus the bullet lines under each heading.
function sections(text, source) {
  const lines = withoutFences(text).split('\n');
  const headings = [];
  lines.forEach((line, at) => { const found = /^#{1,6}\s+(.+?)\s*$/.exec(line); if (found) headings.push({ at: at + 1, text: found[1] }); });
  const headingAt = (line) => headings.filter((item) => item.at < line).pop()?.text ?? '';
  const tables = tableBlocks(text).filter((block) => isSeparator(block.lines[1])).map((block) => ({
    source, heading: headingAt(block.line), header_row: block.lines[0], headers: cellsOf(block.lines[0]).map(compact),
    rows: block.lines.slice(2).map((raw) => ({ raw, cells: cellsOf(raw) })),
  }));
  const bullets = lines.flatMap((line, at) => (/^\s*[-*]\s+/.test(line) ? [{ source, heading: headingAt(at + 1), line }] : []));
  return { tables, bullets };
}

function matchRows(ref, { tables, bullets }) {
  const out = [];
  const push = (table, rows) => { if (rows.length) out.push({ ref, source: table.source, heading: table.heading, header_row: table.header_row, rows: rows.map((row) => row.raw) }); };
  const rule = RULE_REF.exec(ref);
  if (AS_REF.test(ref)) {
    for (const table of tables) push(table, table.rows.filter((row) => row.cells[0] && (compact(row.cells[0]) === ref || tokenIn(compact(row.cells[0]).split(/\s/)[0] ?? '', ref) || new RegExp(`^${ref}(?![A-Za-z0-9_-])`).test(row.cells[0].replace(/[`*]/g, '').trim()))));
  } else if (ref.startsWith('인터페이스 ')) {
    const name = compact(ref.slice('인터페이스 '.length)).toLowerCase();
    for (const table of tables) {
      const at = table.headers.indexOf('인터페이스');
      if (at >= 0) push(table, table.rows.filter((row) => compact(row.cells[at] ?? '').toLowerCase() === name));
      const stored = table.headers.indexOf('저장인터페이스');
      if (stored >= 0) push(table, table.rows.filter((row) => String(row.cells[stored] ?? '').split(/[,、]/).some((cell) => compact(cell.replace(/[(（].*$/, '')).toLowerCase() === name)));
    }
  } else if (rule) {
    for (const table of tables.filter((item) => /규칙\s*책임/.test(item.heading))) push(table, table.rows.filter((row) => row.cells.some((cell) => tokenIn(cell, rule[1]))));
  } else if (ref.startsWith('경계 ')) {
    const name = ref.slice('경계 '.length).trim();
    const boundary = (heading) => /경계|의존\s*방향/.test(heading);
    for (const table of tables.filter((item) => boundary(item.heading) || item.headers.includes('허용의존'))) push(table, table.rows.filter((row) => row.cells.some((cell) => cell.includes(name))));
    const lines = bullets.filter((item) => boundary(item.heading) && item.line.includes(name));
    if (lines.length) out.push({ ref, source: lines[0].source, heading: lines[0].heading, header_row: '', rows: lines.map((item) => item.line) });
  }
  return out;
}

// Pure: { resolved: [{ ref, source, heading, header_row, rows }], unresolved: [ref] }.
export function resolveDesignRefs({ refs, design = '', data = '' }) {
  const documents = [sections(design, 'tactical-design.md'), sections(data, 'data.md')];
  const resolved = [], unresolved = [], given = new Set();
  const decisions = dataDecisions(data);
  for (const ref of refs) {
    const found = documents.flatMap((document) => matchRows(ref, document));
    if (found.length) resolved.push(...found); else { unresolved.push(ref); continue; }
    // A decision shared by several services of one ticket is given once.
    for (const decision of AS_REF.test(ref) ? decisions : []) {
      if (given.has(decision.name) || !tokenIn(decision.fields['대상'] ?? '', ref)) continue;
      given.add(decision.name);
      resolved.push({ ref, source: 'data.md', heading: `데이터 아키텍처 § ${decision.name}`, header_row: '', rows: decisionLines(decision) });
    }
  }
  return { resolved, unresolved };
}

// The resolved rows as compact Markdown: per reference, the source and heading, the table header and the matching rows.
export function renderDesignRows({ resolved, unresolved }) {
  const blocks = resolved.map(({ ref, source, heading, header_row: header, rows }) => {
    const separator = header ? `|${cellsOf(header).map(() => '---').join('|')}|\n` : '';
    return `### ${ref} (${source} § ${heading})\n${header ? `${header}\n${separator}` : ''}${rows.join('\n')}`;
  });
  if (unresolved.length) blocks.push(`### 찾지 못한 참조\n${unresolved.map((ref) => `- ${ref}`).join('\n')}`);
  return blocks.join('\n\n');
}

// Advisory notes for plan-set-structure (the reviewer judges the content): unresolved references, and an AS id the ticket implements but does not reference.
export function referenceFindings({ ticket, body, design, data = '', application = {} }) {
  const refs = parseDesignRefs(body) ?? [];
  const { unresolved } = resolveDesignRefs({ refs, design, data });
  const findings = unresolved.map((ref) => `${ticket}.md 설계 참조 \`${ref}\` matches no row of tactical-design.md or data.md; name an existing design row`);
  for (const id of application[ticket] ?? []) if (!refs.includes(id)) findings.push(`${ticket}.md implements ${id} (tickets.json application_services) but 설계 참조 does not list it; add \`- ${id}\``);
  return findings;
}

// The rendered design rows of one ticket from the current design files, or null when the ticket has no `## 설계 참조`.
export async function designRowsForTicket({ root, planSetId, body }) {
  const refs = parseDesignRefs(body);
  if (!refs) return null;
  const read = (path) => readFile(join(root, path), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  const [design, data] = await Promise.all([read(`docs/specs/${planSetId}/tactical-design.md`), read(`docs/implementation/${planSetId}/data.md`)]);
  return renderDesignRows(resolveDesignRefs({ refs, design, data }));
}
