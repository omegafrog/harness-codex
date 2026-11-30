// Deterministic structure check of a draft plan set (the `plans.md` index and its ticket documents), run before a plan
// review attempt is admitted. It reads table cells, ticket IDs and the dependency declaration only; never meaning.
const DEPENDENCY_HEADER = /^(의존성|dependencies|depends on)$/i;
const DECLARATION = /^\s*(?:[-*]\s+)?\**선행 (?:ticket|티켓)\**\s*:\**(.*)$/;
const NONE = '없음';

export const dependencySection = (text) => /^##\s+의존성[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(text)?.[1];

const withoutFences = (text) => text.replace(/\r/g, '').replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, (block) => block.replace(/[^\n]+/g, ''));
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
const isSeparator = (line) => line !== undefined && cellsOf(line).every((cell) => /^:?-+:?$/.test(cell));
const plain = (value) => value.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, ' ').replace(/[`*]/g, '').trim();
// The ticket IDs of a dependency value: ID-shaped tokens. `없음` and punctuation carry none.
const idsIn = (value) => [...new Set([...plain(value).matchAll(/[A-Za-z0-9][A-Za-z0-9._-]*/g)].map(([token]) => token.replace(/[._-]+$/, '')))];
const rowId = (cell = '') => {
  const target = /\]\((?:\.\/)?([^()/#]+)\.md(?:#[^)]*)?\)/.exec(cell)?.[1];
  return target ?? (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(plain(cell)) ? plain(cell) : null);
};

// Contiguous runs of `|` lines.
function tableBlocks(text) {
  const blocks = [];
  let block = null;
  withoutFences(text).split('\n').forEach((line, number) => {
    if (!line.trim().startsWith('|')) { block = null; return; }
    if (!block) blocks.push(block = { line: number + 1, lines: [] });
    block.lines.push(line);
  });
  return blocks;
}

function readIndex(index, known, findings) {
  const listed = new Map();
  const tables = [];
  for (const block of tableBlocks(index)) {
    if (!isSeparator(block.lines[1])) {
      findings.push(`plans.md line ${block.line}: ${block.lines.length} table row(s) are outside any table (no header and separator); keep every ticket row in the one index table without blank lines: ${block.lines.map((line) => line.trim().slice(0, 80)).join(' / ')}`);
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
    const id = rowId(cells[ticketColumn]);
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

export function planSetStructureFindings({ index, plans }) {
  const findings = [];
  const known = new Set(plans.map((plan) => plan.id));
  const listed = readIndex(index, known, findings);
  const graph = new Map();
  for (const [id, needs] of listed) for (const need of needs) if (!known.has(need)) findings.push(`plans.md: ticket ${id} depends on ${need}, which is not a ticket of the plan set`);
  for (const { id, body } of plans) {
    if (!listed.has(id)) findings.push(`ticket ${id}.md is not listed in the plans.md index table`);
    const { ids, problem } = declaredDependencies(body);
    if (problem) findings.push(`${id}.md ${problem}`);
    for (const need of ids ?? []) if (!known.has(need)) findings.push(`${id}.md 의존성 names ${need}, which is not a ticket of the plan set`);
    const indexed = listed.get(id);
    if (ids && indexed) {
      const onlyIndex = indexed.filter((need) => !ids.includes(need));
      const onlyTicket = ids.filter((need) => !indexed.includes(need));
      if (onlyIndex.length || onlyTicket.length) findings.push(`dependencies of ${id} disagree: only in plans.md [${onlyIndex.join(', ')}], only in ${id}.md [${onlyTicket.join(', ')}]`);
    }
    graph.set(id, [...new Set([...(indexed ?? []), ...(ids ?? [])])].filter((need) => known.has(need)));
  }
  for (const cycle of cycles(graph)) findings.push(`dependency cycle: ${cycle}`);
  return findings;
}
