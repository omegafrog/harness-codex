// Where ids occur in a Markdown document, as compact line ranges, so a read-only helper reads those parts instead of the whole file.
import { readFile } from 'node:fs/promises';

const SECTION_LIMIT = 120, SECTION_BYTES = 12000, TOTAL_LIMIT = 400;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function headings(lines) {
  const out = []; let fence = null;
  lines.forEach((line, i) => {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) { fence = fence === null ? f[1][0] : (f[1][0] === fence ? null : fence); return; }
    const m = fence === null && /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (m) out.push({ line: i + 1, level: m[1].length, title: m[2] });
  });
  return out;
}

// Every heading outside code fences with the line range of its section (up to the next heading of the same or a higher level).
export function headingRanges(text) {
  const lines = String(text ?? '').replace(/\n$/, '').split('\n'), hs = headings(lines);
  return hs.map((h, k) => {
    const next = hs.slice(k + 1).find((x) => x.level <= h.level);
    return { from: h.line, to: next ? next.line - 1 : lines.length, level: h.level, title: h.title };
  });
}

function sectionOf(hs, n, total) {
  let k = -1;
  for (let i = 0; i < hs.length && hs[i].line <= n; i++) k = i;
  if (k < 0) { const next = hs.find((h) => h.line > n); return { from: 1, to: next ? next.line - 1 : total, heading: '' }; }
  const h = hs[k], next = hs.slice(k + 1).find((x) => x.level <= h.level);
  return { from: h.line, to: next ? next.line - 1 : total, heading: h.title };
}

// Occurrence lines of each id (word-bounded; `-` and `_` count as word characters).
function occurrences(lines, ids) {
  const found = [];
  for (const id of ids) {
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escape(id)}(?![A-Za-z0-9_-])`);
    lines.forEach((line, i) => { if (re.test(line)) found.push({ id, line: i + 1 }); });
  }
  return found;
}

function build(lines, hs, found, limit) {
  const raw = [];
  for (const { id, line } of found) {
    const sec = sectionOf(hs, line, lines.length);
    const small = sec.to - sec.from + 1 <= limit && Buffer.byteLength(lines.slice(sec.from - 1, sec.to).join('\n')) <= SECTION_BYTES;
    if (small) raw.push({ ...sec, ids: [id] });
    else {
      raw.push({ from: line, to: line, heading: sec.heading, ids: [id] });
      if (lines[line - 1].startsWith('|')) {
        let top = line; while (top > 1 && lines[top - 2].startsWith('|')) top--;
        raw.push({ from: top, to: Math.min(top + 1, line), heading: sec.heading, ids: [id] });
      }
    }
  }
  raw.sort((a, b) => a.from - b.from || a.to - b.to);
  const ranges = [];
  for (const r of raw) {
    const last = ranges[ranges.length - 1];
    if (last && r.from <= last.to + 1) { last.to = Math.max(last.to, r.to); for (const id of r.ids) if (!last.ids.includes(id)) last.ids.push(id); }
    else ranges.push({ ...r, ids: [...r.ids] });
  }
  return ranges;
}

export function idLocations({ text, ids, path }) {
  const lines = String(text ?? '').split('\n'), hs = headings(lines);
  const found = occurrences(lines, [...new Set(ids)]);
  let ranges = build(lines, hs, found, SECTION_LIMIT);
  if (ranges.reduce((n, r) => n + r.to - r.from + 1, 0) > TOTAL_LIMIT) ranges = build(lines, hs, found, 0);
  return { path, ranges };
}

// Locations over the assignment's documents ({ logicalPath: filePath }); `plan` lists the ids to find per logical path
// (an array for every document, or `{ path: ids }`). Documents without a hit are left out.
export async function documentLocations({ documents, ids, read = (file) => readFile(file, 'utf8') }) {
  const out = [];
  for (const [logical, file] of Object.entries(documents || {})) {
    const own = Array.isArray(ids) ? ids : ids?.[logical];
    if (!own?.length) continue;
    const text = await read(file).catch(() => null);
    if (text === null) continue;
    const loc = idLocations({ text, ids: own, path: file });
    if (loc.ranges.length) out.push(loc);
  }
  return out;
}

export const locationsText = (locations) => (locations || []).map((d) => `${d.path}: ${d.ranges.map((r) => `${r.from}-${r.to}${r.heading ? ` (${r.heading.slice(0, 60)})` : ''} [${r.ids.join(', ')}]`).join('; ')}`).join('\n');
export const LOCATIONS_INSTRUCTION = "Read only these line ranges of the design documents (`sed -n 'FROM,TOp' <path>`), not whole files; read more only for a reference you must follow.";
