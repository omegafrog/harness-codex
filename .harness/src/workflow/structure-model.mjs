// ADR-016 D4: the one parser that reads stage document tables into a structure model.
// Every gate and the boundary checker read tables through here, so one document is parsed once.
import { asFieldLines, isReaderLayout } from './requirements-layout.mjs';

const unique = (values) => [...new Set(values)];
export const clean = (value) => String(value ?? '').replace(/<br\s*\/?>/gi, ' ').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
export const isBlank = (value) => !clean(value) || /^[-–—]$/.test(clean(value));
export const ids = (value, pattern) => unique(clean(value).match(pattern) || []);
// The cells of one Markdown table line (escaped `\|` stays inside its cell).
export const rowCells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|\s*$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));

export const outsideFences = (text) => {
  let fenced = false;
  const lines = String(text).split(/\r?\n/).map((line) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return ''; }
    return fenced ? '' : line;
  });
  // requirements.md gives each rule a heading; its readers want one line per rule.
  return isReaderLayout(lines.join('\n')) ? asFieldLines(lines) : lines;
};

function readTables(text) {
  const lines = outsideFences(text);
  const tables = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) continue;
    const header = rowCells(lines[i]).map(clean);
    const rows = [];
    i += 2;
    while (i < lines.length && /^\s*\|/.test(lines[i])) {
      const row = rowCells(lines[i]);
      if (row.some((cell) => !isBlank(cell))) rows.push(Object.freeze(Object.fromEntries(header.map((name, index) => [name, row[index] ?? '']))));
      i += 1;
    }
    i -= 1;
    tables.push(Object.freeze({ header: Object.freeze(header), rows: Object.freeze(rows) }));
  }
  return Object.freeze(tables);
}

// The model is immutable, so the same text is parsed once and shared by every reader.
const CACHE_LIMIT = 64;
const cache = new Map();
// Tables outside fenced code blocks, keyed by their header cells.
export function parseTables(text) {
  const key = String(text ?? '');
  let tables = cache.get(key);
  if (!tables) {
    tables = readTables(key);
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, tables);
  }
  return tables;
}

// A document by its numbered top-level sections; a section is "filled" once its heading is present.
export function sections(text) {
  const body = outsideFences(text).join('\n');
  const parts = {};
  const matches = [...body.matchAll(/^##[ \t]+(\d+)(?!\d)/gm)];
  matches.forEach((match, index) => { parts[Number(match[1])] = body.slice(match.index, matches[index + 1]?.index ?? body.length); });
  return parts;
}

// The rows of every table of the section that has all the key columns.
export const rowsOf = (section, ...required) => parseTables(section || '').filter((table) => required.every((name) => table.header.includes(name))).flatMap((table) => table.rows);

// The structure model of one document: its tables and numbered sections.
export const structureOf = (text) => ({ tables: parseTables(text), sections: sections(text) });
