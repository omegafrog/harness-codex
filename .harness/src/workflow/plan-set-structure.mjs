// Deterministic structure check of a draft plan set (the `plans.md` index and its ticket documents), run before a plan
// review attempt is admitted. It reads table cells, ticket IDs and the dependency declaration only; never meaning.
import { requirementIdDigests } from './requirements-id-diff.mjs';
import { hasDesignReferences, referenceFindings } from './design-refs.mjs';

const DEPENDENCY_HEADER = /^(의존성|dependencies|depends on)$/i;
const DECLARATION = /^\s*(?:[-*]\s+)?\**선행 (?:ticket|티켓)\**\s*:\**(.*)$/;
const NONE = '없음';

export const dependencySection = (text) => /^##\s+의존성[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(text)?.[1];

export const withoutFences = (text) => text.replace(/\r/g, '').replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, (block) => block.replace(/[^\n]+/g, ''));
export const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
export const isSeparator = (line) => line !== undefined && cellsOf(line).every((cell) => /^:?-+:?$/.test(cell));
const plain = (value) => value.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, ' ').replace(/[`*]/g, '').trim();
// The ticket IDs of a dependency value: ID-shaped tokens. `없음` and punctuation carry none.
const idsIn = (value) => [...new Set([...plain(value).matchAll(/[A-Za-z0-9][A-Za-z0-9._-]*/g)].map(([token]) => token.replace(/[._-]+$/, '')))];
const note = (_label, code, why, path, line) => ({ gate: 'plan_set_structure', code, why, path, line });
const rowId = (cell = '') => {
  const target = /\]\((?:\.\/)?([^()/#]+)\.md(?:#[^)]*)?\)/.exec(cell)?.[1];
  return target ?? (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(plain(cell)) ? plain(cell) : null);
};

// Contiguous runs of `|` lines.
export function tableBlocks(text) {
  const blocks = [];
  let block = null;
  withoutFences(text).split('\n').forEach((line, number) => {
    if (!line.trim().startsWith('|')) { block = null; return; }
    if (!block) blocks.push(block = { line: number + 1, lines: [] });
    block.lines.push(line);
  });
  return blocks;
}

function readIndex(index, known, findings, notes = []) {
  const listed = new Map();
  const tables = [];
  for (const block of tableBlocks(index)) {
    if (!isSeparator(block.lines[1])) {
      notes.push(note('plans.md', 'INDEX_ROWS_OUTSIDE_TABLE', `${block.lines.length} table row(s) are outside any table (no header and separator): ${block.lines.map((line) => line.trim().slice(0, 80)).join(' / ')}`, 'plans.md', block.line));
      continue;
    }
    const column = cellsOf(block.lines[0]).findIndex((cell) => DEPENDENCY_HEADER.test(plain(cell)));
    if (column >= 0) tables.push({ column, rows: block.lines.slice(2).map(cellsOf) });
  }
  if (tables.length !== 1) {
    findings.push(`plans.md must have exactly one index table with a 의존성 column; found ${tables.length}`);
    return listed;
  }
  const [{ column, rows }] = tables;
  // The ticket column is the one that names the most listed tickets, so order or Issue columns do not shift it.
  const width = Math.max(0, ...rows.map((cells) => cells.length));
  const scores = Array.from({ length: width }, (_, at) => at === column ? -1 : rows.filter((cells) => known.has(rowId(cells[at]))).length);
  const ticketColumn = Math.max(0, scores.indexOf(Math.max(...scores)));
  for (const cells of rows) {
    // Any cell that holds a known ticket ID names the row's ticket; only a row with no known ticket and no ID-shaped cell is blocking.
    let id = rowId(cells[ticketColumn]);
    if (!known.has(id)) id = cells.flatMap((cell, at) => (at === column ? [] : [rowId(cell), ...idsIn(cell)])).find((candidate) => known.has(candidate)) ?? id;
    if (!id) { findings.push(`plans.md index row has no ticket ID in its ticket column: | ${cells.join(' | ').slice(0, 120)} |`); continue; }
    if (listed.has(id)) { findings.push(`plans.md lists ticket ${id} more than once`); continue; }
    if (!known.has(id)) findings.push(`plans.md lists ticket ${id}, but ${id}.md does not exist in the plan set`);
    listed.set(id, idsIn(cells[column] ?? ''));
  }
  return listed;
}

// The `선행 ticket:` declaration (its line up to the first sentence end, plus list items under it), or a bare `없음`.
function declaredDependencies(body) {
  const section = dependencySection(withoutFences(body));
  if (section === undefined) return { problem: 'has no `## 의존성` section' };
  const lines = section.split('\n');
  const found = lines.flatMap((line, at) => DECLARATION.test(line) ? [at] : []);
  if (!found.length && plain(section).replace(/\.$/, '') === NONE) return { ids: [] };
  if (found.length !== 1) return { problem: `\`## 의존성\` needs exactly one \`선행 ticket:\` line (or only \`${NONE}\`); found ${found.length}` };
  let value = DECLARATION.exec(lines[found[0]])[1].split(/[.。](?=\s|$)/)[0];
  if (!value.trim()) {
    for (const line of lines.slice(found[0] + 1)) {
      const item = /^\s*[-*]\s+(.*)$/.exec(line)?.[1];
      if (item !== undefined) value += `, ${/^(?:`[^`]*`|\S+)/.exec(item)?.[0] ?? ''}`;
      else if (line.trim()) break;
    }
  }
  const ids = idsIn(value);
  if (!ids.length && !value.includes(NONE)) return { problem: `\`선행 ticket:\` names no ticket ID and is not \`${NONE}\`` };
  return { ids };
}

function cycles(graph) {
  const found = [];
  const done = new Set();
  const visit = (id, path) => {
    if (path.includes(id)) { found.push([...path.slice(path.indexOf(id)), id].join(' -> ')); return; }
    if (done.has(id)) return;
    for (const need of graph.get(id) ?? []) visit(need, [...path, id]);
    done.add(id);
  };
  for (const id of graph.keys()) visit(id, []);
  return found;
}

export function planSetStructureFindings({ index, plans, notes = [] }) {
  const findings = [];
  const known = new Set(plans.map((plan) => plan.id));
  const listed = readIndex(index, known, findings, notes);
  const graph = new Map();
  for (const [id, needs] of listed) for (const need of needs) if (!known.has(need)) findings.push(`plans.md: ticket ${id} depends on ${need}, which is not a ticket of the plan set`);
  for (const { id, body } of plans) {
    if (!listed.has(id)) findings.push(`ticket ${id}.md is not listed in the plans.md index table`);
    const { ids, problem } = declaredDependencies(body);
    if (problem) notes.push(note('', 'DEPENDENCY_DECLARATION_SHAPE', `${id}.md ${problem}`, `${id}.md`));
    for (const need of ids ?? []) if (!known.has(need)) findings.push(`${id}.md 의존성 names ${need}, which is not a ticket of the plan set`);
    const indexed = listed.get(id);
    if (ids && indexed) {
      const onlyIndex = indexed.filter((need) => !ids.includes(need));
      const onlyTicket = ids.filter((need) => !indexed.includes(need));
      if (onlyIndex.length || onlyTicket.length) notes.push(note(`${id}.md`, 'DEPENDENCIES_DISAGREE', `dependencies of ${id} disagree: only in plans.md [${onlyIndex.join(', ')}], only in ${id}.md [${onlyTicket.join(', ')}]`, `${id}.md`));
    }
    graph.set(id, [...new Set([...(indexed ?? []), ...(ids ?? [])])].filter((need) => known.has(need)));
  }
  for (const cycle of cycles(graph)) findings.push(`dependency cycle: ${cycle}`);
  return findings;
}

// Cell equality ignores formatting only: markup, escapes, entities, link targets and whitespace.
const normalized = (value = '') => value.replace(/<\/?(?:br|ul|ol|li|code|p|b|strong|em|i)\s*\/?>/gi, ' ')
  .replace(/\[([^\]]*)\]\([^)\s]*\)/g, '$1').replace(/\\\|/g, '|').replace(/`|\*\*/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/->/g, '→').replace(/\s+/g, ' ').trim();
export const compact = (value) => normalized(value).replace(/ /g, '');

function headedTables(text) {
  return tableBlocks(text).filter((block) => isSeparator(block.lines[1])).map((block) => ({
    headers: cellsOf(block.lines[0]).map(compact),
    rows: block.lines.slice(2).map(cellsOf),
  }));
}

const AS_ID = /^AS-\d+$/;
const PROCEDURE_HEADERS = ['메서드', '호출순서', '트랜잭션경계'];

// `name(params) → result` entries of a signature cell, split on top-level `;` and line breaks.
function signatures(cell) {
  const text = normalized(cell.replace(/<br\s*\/?>|<\/li>/gi, ';'));
  const segments = [''];
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ';' && depth <= 0) segments.push('');
    else segments[segments.length - 1] += char;
  }
  return segments.flatMap((segment) => {
    // Qualifier words before the head (e.g. Korean `기존`) are structural: they hold no ASCII letter, digit or `_`.
    const head = /^\s*(?:[^\sA-Za-z0-9_]+\s+)*(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)\s*\(/.exec(segment);
    if (!head) return [];
    let at = head[0].length;
    for (let open = 1; at < segment.length; at += 1) {
      if (segment[at] === '(') open += 1;
      if (segment[at] === ')' && --open === 0) break;
    }
    // A trailing ` — note` explains the signature and is not part of it.
    const result = segment.slice(at + 1).split(' — ')[0].replace(/^\s*→/, '').replace(/[.。]\s*$/, '');
    return [{ name: head[1], params: compact(segment.slice(head[0].length, at)), result: compact(result) }];
  });
}

// Harness copies a ticket's Application Service cells and interface signature cells from the design when the design has exactly one row for that AS id.
// Only differing, non-signature columns that the design table also has are replaced, with the design's original cell text.
export function copyTacticalRows({ design, body }) {
  if (hasDesignReferences(body)) return { body, copied: [] };
  const services = new Map();
  for (const block of tableBlocks(design).filter((item) => isSeparator(item.lines[1]))) {
    const headers = cellsOf(block.lines[0]).map(compact);
    if (!headers.includes('호출순서')) continue;
    for (const line of block.lines.slice(2)) {
      const cells = cellsOf(line);
      const id = compact(cells[0]);
      if (AS_ID.test(id)) services.set(id, [...(services.get(id) ?? []), { headers, cells }]);
    }
  }
  const lines = body.split('\n');
  const copied = [];
  for (const block of tableBlocks(body).filter((item) => isSeparator(item.lines[1]))) {
    const headers = cellsOf(block.lines[0]).map(compact);
    if (!PROCEDURE_HEADERS.some((header) => headers.includes(header))) continue;
    block.lines.slice(2).forEach((raw, offset) => {
      const at = block.line - 1 + 2 + offset;
      const cells = cellsOf(raw);
      const id = compact(cells[0]);
      const designed = services.get(id);
      if (designed?.length !== 1) return;
      const columns = [];
      headers.forEach((header, column) => {
        if (column === 0 || header === '인터페이스' || header === '시그니처' || column >= cells.length) return;
        const source = designed[0].headers.indexOf(header);
        if (source < 0 || source >= designed[0].cells.length) return;
        if (compact(designed[0].cells[source]) === compact(cells[column])) return;
        cells[column] = designed[0].cells[source];
        columns.push(header);
      });
      if (!columns.length) return;
      lines[at] = `| ${cells.join(' | ')} |`;
      copied.push({ id, columns });
    });
  }
  // Interface signature cells: copied from the design when it has exactly one row for the interface and a ticket method differs.
  const interfaces = new Map();
  for (const block of tableBlocks(design).filter((item) => isSeparator(item.lines[1]))) {
    const headers = cellsOf(block.lines[0]).map(compact);
    const nameAt = headers.indexOf('인터페이스'), signatureAt = headers.indexOf('시그니처');
    if (nameAt < 0 || signatureAt < 0) continue;
    for (const line of block.lines.slice(2)) {
      const cells = cellsOf(line);
      const name = compact(cells[nameAt] ?? '');
      interfaces.set(name, [...(interfaces.get(name) ?? []), cells[signatureAt] ?? '']);
    }
  }
  for (const block of tableBlocks(body).filter((item) => isSeparator(item.lines[1]))) {
    const headers = cellsOf(block.lines[0]).map(compact);
    const nameAt = headers.indexOf('인터페이스'), signatureAt = headers.indexOf('시그니처');
    if (nameAt < 0 || signatureAt < 0) continue;
    block.lines.slice(2).forEach((raw, offset) => {
      const cells = cellsOf(raw);
      const name = compact(cells[nameAt] ?? '');
      const designed = interfaces.get(name);
      if (designed?.length !== 1 || signatureAt >= cells.length) return;
      const wanted = signatures(designed[0]);
      if (!wanted.length) return;
      const same = signatures(cells[signatureAt]).every((method) => wanted.some((candidate) => candidate.name === method.name && candidate.params === method.params && candidate.result === method.result));
      if (same) return;
      cells[signatureAt] = designed[0];
      lines[block.line - 1 + 2 + offset] = `| ${cells.join(' | ')} |`;
      copied.push({ id: name, columns: ['시그니처'] });
    });
  }
  return { body: lines.join('\n'), copied };
}

// Ticket rows copied from the tactical design: Application Service rows and outbound interface signatures.
export function tacticalCopyFindings({ design, data = '', plans, applicationServices = {} }) {
  const application = applicationServices;
  const services = new Map();
  const interfaces = new Map();
  for (const { headers, rows } of headedTables(design)) {
    const nameAt = headers.indexOf('인터페이스');
    const signatureAt = headers.indexOf('시그니처');
    for (const cells of rows) {
      const id = compact(cells[0]);
      if (AS_ID.test(id) && headers.includes('호출순서')) services.set(id, [...(services.get(id) ?? []), new Map(headers.map((header, at) => [header, compact(cells[at])]))]);
      if (nameAt < 0 || signatureAt < 0) continue;
      const name = compact(cells[nameAt]);
      interfaces.set(name, [...(interfaces.get(name) ?? []), ...signatures(cells[signatureAt] ?? '')]);
    }
  }
  const findings = [];
  const copy = 'copy the row from tactical-design.md verbatim';
  for (const { id: ticket, body } of plans) {
    // A ticket with `## 설계 참조` names design rows instead of copying them: its references are checked, not copies.
    if (hasDesignReferences(body)) { findings.push(...referenceFindings({ ticket, body, design, data, application })); continue; }
    for (const { headers, rows } of headedTables(body)) {
      const nameAt = headers.indexOf('인터페이스');
      const signatureAt = headers.indexOf('시그니처');
      const procedure = PROCEDURE_HEADERS.some((header) => headers.includes(header));
      for (const cells of rows) {
        const row = compact(cells[0]);
        if (procedure && services.has(row)) {
          // The first column is the ID itself. With several design rows for one ID, the closest one is reported.
          const differences = services.get(row).map((designed) => headers.filter((header, at) => at > 0 && designed.has(header) && designed.get(header) !== compact(cells[at])))
            .sort((left, right) => left.length - right.length)[0];
          if (differences.length) findings.push(`${ticket}.md ${row}: column ${differences.join(', ')} differs from tactical-design.md; ${copy}`);
        }
        if (nameAt < 0 || signatureAt < 0) continue;
        const name = compact(cells[nameAt]);
        const designed = interfaces.get(name);
        // No parsed signature means the design gives nothing to compare with.
        if (!designed?.length) continue;
        for (const method of signatures(cells[signatureAt] ?? '')) {
          const same = designed.filter((candidate) => candidate.name === method.name);
          if (same.some((candidate) => candidate.params === method.params && candidate.result === method.result)) continue;
          const column = !same.length ? '시그니처 (the design interface has no such method)'
            : same.some((candidate) => candidate.params === method.params) ? '시그니처 result'
              : same.some((candidate) => candidate.result === method.result) ? '시그니처 parameters' : '시그니처 parameters and result';
          findings.push(`${ticket}.md ${name}.${method.name}: column ${column} differs from tactical-design.md; ${copy}`);
        }
      }
    }
  }
  return findings;
}

// Every INV/EX/AC id of requirements.md is owned by exactly one ticket: the first column of the tables under the
// ticket's `## 소유 규칙과 검증` section. Plan sets without that section predate the rule and are skipped.
const OWNED_ID = /\b(?:INV|EX|AC)-\d+\b/g;
const OWNERSHIP_SECTION = /^##\s+소유 규칙과 검증[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m;
// Each defined id belongs to the BIZ whose heading precedes it; a heading of the same or a higher level that is not a BIZ ends that section.
function requirementBizByIdMap(requirements) {
  const biz = new Map();
  let current = null;
  let level = 0;
  let fenced = false;
  for (const line of String(requirements ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^\s{0,3}(#{1,6})\s+[*_`\[]*(BIZ-\d+)\b/.exec(line);
    if (heading) { current = heading[2]; level = heading[1].length; continue; }
    const other = /^\s{0,3}(#{1,6})\s/.exec(line);
    if (other && other[1].length <= level) { current = null; level = 0; }
    const item = /^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?[*_`\[]*((?:INV|EX|AC)-\d+)\b/.exec(line);
    if (item && !biz.has(item[1])) biz.set(item[1], current);
  }
  return biz;
}

export function requirementOwnershipFindings({ requirements, plans, tickets = null }) {
  if (!String(requirements ?? '').trim()) return [];
  const sections = plans.map((plan) => ({ id: plan.id, text: OWNERSHIP_SECTION.exec(withoutFences(plan.body))?.[1] })).filter((item) => item.text !== undefined);
  if (!sections.length) return [];
  const defined = Object.keys(requirementIdDigests(requirements)).filter((id) => /^(?:INV|EX|AC)-\d+$/.test(id));
  const owners = new Map();
  for (const { id: ticket, text } of sections) {
    for (const { headers, rows } of headedTables(text)) {
      if (headers[0] !== '요구') continue;
      for (const cells of rows) for (const id of normalized(cells[0] ?? '').match(OWNED_ID) ?? []) owners.set(id, [...new Set([...(owners.get(id) ?? []), ticket])]);
    }
  }
  const bizOf = requirementBizByIdMap(requirements);
  const candidates = (biz) => (biz ? (tickets?.tickets ?? []).filter((item) => item?.id && (item.biz_ids ?? []).includes(biz)).map((item) => item.id) : []);
  const findings = [];
  for (const [id, owning] of owners) {
    if (owning.length < 2) continue;
    const inBiz = candidates(bizOf.get(id) ?? null).filter((ticket) => owning.includes(ticket));
    const hint = inBiz.length ? `; ${bizOf.get(id)} tickets among them: ${inBiz.join(', ')}, so keep it in one of those` : '';
    findings.push(`${id} is owned by ${owning.join(', ')}; the GUIDE requires exactly one owner, so keep it in one ticket's \`## 소유 규칙과 검증\` table${hint}`);
  }
  const groups = new Map();
  for (const id of defined.filter((item) => !owners.has(item))) {
    const biz = bizOf.get(id) ?? null;
    groups.set(biz, [...(groups.get(biz) ?? []), id]);
  }
  for (const [biz, ids] of groups) {
    const names = candidates(biz);
    const target = names.length ? `of exactly one of its tickets: ${names.join(', ')}` : 'of exactly one ticket';
    findings.push(`${biz ? `${biz} ids` : 'ids outside any BIZ section'} owned by no ticket: ${ids.join(', ')}; add each to the \`## 소유 규칙과 검증\` table ${target}`);
  }
  const unknown = [...owners.keys()].filter((id) => !defined.includes(id));
  if (unknown.length) findings.push(`ids owned by a ticket but not defined in requirements.md: ${unknown.join(', ')}`);
  return findings;
}

// Batch 1 repairs: Harness writes what it already knows instead of refusing how it is written.
// A blank line inside the index table splits it; the rows around it are joined again.
export function repairIndexTable(index) {
  const lines = index.split('\n');
  const fenced = withoutFences(index).split('\n');
  const out = [];
  let removed = 0;
  lines.forEach((line, at) => {
    if (!line.trim() && fenced[at] === line) {
      const before = out.length ? out[out.length - 1] : '';
      const after = lines.slice(at + 1).find((next) => next.trim());
      if (before.trim().startsWith('|') && after?.trim().startsWith('|')) { removed += 1; return; }
    }
    out.push(line);
  });
  return { index: out.join('\n'), removed };
}

const idList = (ids) => (ids.length ? ids.join(', ') : NONE);

// Rewrites the `선행 ticket:` declaration of one ticket body to `ids`; the rest of the body is kept.
export function writeDependencyLine(body, ids) {
  const line = `선행 ticket: ${idList(ids)}`;
  const lines = body.split('\n');
  const start = lines.findIndex((item) => /^##\s+의존성/.test(item));
  if (start < 0) return `${body.replace(/\s*$/, '')}\n\n## 의존성\n\n${line}\n`;
  let end = lines.findIndex((item, at) => at > start && /^##\s/.test(item));
  if (end < 0) end = lines.length;
  const found = [];
  for (let at = start + 1; at < end; at += 1) if (DECLARATION.test(lines[at])) found.push(at);
  if (!found.length) {
    const rest = lines.slice(start + 1, end).filter((item) => item.trim() && plain(item).replace(/\.$/, '') !== NONE);
    lines.splice(start + 1, end - start - 1, '', line, ...(rest.length ? ['', ...rest] : []), '');
    return lines.join('\n');
  }
  const drop = new Set(found.slice(1));
  // List items under a declaration with an empty value belong to it.
  for (const at of found) if (!DECLARATION.exec(lines[at])[1].trim()) for (let next = at + 1; next < end && /^\s*[-*]\s+/.test(lines[next]); next += 1) drop.add(next);
  lines[found[0]] = line;
  return lines.filter((_, at) => !drop.has(at)).join('\n');
}

// Writes the dependency lists: tickets.json `depends_on` when it names the ticket, else the ticket's own declaration, else the index.
// Returns the changed index text and ticket bodies; a dependency on a missing ticket or a cycle is left for the blocking check.
export function repairDependencies({ index, plans, dependsOn = new Map() }) {
  const known = new Set(plans.map((plan) => plan.id));
  const repaired = [];
  const lines = index.split('\n');
  const rows = new Map();
  for (const block of tableBlocks(index)) {
    if (!isSeparator(block.lines[1])) continue;
    const column = cellsOf(block.lines[0]).findIndex((cell) => DEPENDENCY_HEADER.test(plain(cell)));
    if (column < 0) continue;
    const body = block.lines.slice(2).map((raw, offset) => ({ at: block.line - 1 + 2 + offset, cells: cellsOf(raw) }));
    const width = Math.max(0, ...body.map((row) => row.cells.length));
    const scores = Array.from({ length: width }, (_, at) => at === column ? -1 : body.filter((row) => known.has(rowId(row.cells[at]))).length);
    const ticketColumn = Math.max(0, scores.indexOf(Math.max(...scores)));
    for (const row of body) {
      const id = rowId(row.cells[ticketColumn]);
      if (known.has(id) && !rows.has(id)) rows.set(id, { ...row, column });
    }
  }
  const bodies = [];
  for (const plan of plans) {
    const declared = declaredDependencies(plan.body);
    const row = rows.get(plan.id);
    const desired = dependsOn.has(plan.id) ? dependsOn.get(plan.id) : declared.ids ?? (row ? idsIn(row.cells[row.column] ?? '') : null);
    if (!desired) continue;
    if (!declared.ids || declared.ids.join() !== [...desired].join()) {
      const next = writeDependencyLine(plan.body, desired);
      if (next !== plan.body) { bodies.push({ id: plan.id, body: next }); repaired.push(`Harness wrote the \`선행 ticket:\` line of ${plan.id}.md: ${idList(desired)}`); }
    }
    if (row && idsIn(row.cells[row.column] ?? '').join() !== [...desired].join()) {
      const cells = [...row.cells];
      cells[row.column] = idList(desired);
      lines[row.at] = `| ${cells.join(' | ')} |`;
      repaired.push(`Harness wrote the plans.md 의존성 cell of ${plan.id}: ${idList(desired)}`);
    }
  }
  return { index: lines.join('\n'), bodies, repaired };
}
