// Everything one design reviewer needs to judge its ids, in one file: the rows of the ids, the caller rows, the requirement
// lines and the source declarations they name. A reviewer that had to look these up itself made 18-41 calls, and every call
// re-sends all it has read so far. Line numbers are those of the original file, so evidence and caller labels stay valid.
import { fieldForm } from './requirements-layout.mjs';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { declaredNames, esc, ID_TOKEN } from './design-names.mjs';
import { headingRanges } from './id-locations.mjs';

const exec = promisify(execFile);
const bytes = (text) => Buffer.byteLength(text);
export const DESIGN_BUNDLE_TARGET_BYTES = 110 * 1024;
// One call can return about 40 KB; a range stays below that.
export const DESIGN_BUNDLE_RANGE_BYTES = 36000;
const LINE_BYTES = 6000;
// Tried in order until the bundle fits: characters kept around a mention, lines per source declaration, usage lines per type.
const SIZES = [{ around: 300, code: 45, uses: 4 }, { around: 160, code: 30, uses: 3 }, { around: 120, code: 16, uses: 2 }];

const word = (name) => new RegExp(`(?<![A-Za-z0-9_-])${esc(name)}(?![A-Za-z0-9_-])`, 'g');
const cells = (line) => line.split('|');
const isRow = (line) => line.startsWith('|');
const ownerCell = (line) => (isRow(line) ? cells(line)[1] || '' : '');
const NAME = /\b[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)?/g;
const COLLABORATOR = /[a-z0-9](?:Service|Port|Gateway|Repository|Outbox)$/;

// The lines of one document to show: whole, or only the text around the mentions.
function selection(lines) {
  const picked = new Map();
  const header = (i) => { let top = i; while (top > 0 && isRow(lines[top - 1])) top--; return top; };
  const add = (i, spans) => {
    if (isRow(lines[i])) { const top = header(i); if (top !== i) picked.set(top, null); }
    if (picked.get(i) === null) return;
    picked.set(i, spans === null ? null : [...(picked.get(i) || []), ...spans]);
  };
  return {
    whole: (i) => add(i, null),
    around: (i, re, radius) => add(i, [...lines[i].matchAll(re)].map((m) => [Math.max(0, m.index - radius), Math.min(lines[i].length, m.index + m[0].length + radius)])),
    head: (i, length) => add(i, lines[i].length > length ? [[0, length]] : null),
    has: (i) => picked.has(i),
    render: () => [...picked].sort((a, b) => a[0] - b[0]).flatMap(([i, spans]) => numbered(i + 1, spans === null ? lines[i] : cut(lines[i], spans))),
  };
}

function cut(line, spans) {
  const merged = [];
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) { const last = merged.at(-1); if (last && a <= last[1] + 40) last[1] = Math.max(last[1], b); else merged.push([a, b]); }
  const head = isRow(line) ? line.split('|').slice(0, 3).join('|').slice(0, 160) : '';
  if (head && merged[0]?.[0] <= head.length) { merged[0][0] = 0; }
  return `${head && merged[0]?.[0] > 0 ? head : ''}${merged.map(([a, b]) => `${a > 0 ? '…' : ''}${line.slice(a, b)}${b < line.length ? '…' : ''}`).join(' ')}`;
}

// A row over the size of a comfortable output line continues on lines that start with "+".
function numbered(n, text) {
  const out = [];
  let rest = text;
  while (bytes(rest) > LINE_BYTES) {
    let at = Math.floor(rest.length * LINE_BYTES / bytes(rest));
    const stop = Math.max(rest.lastIndexOf(' ', at), rest.lastIndexOf('.', at));
    if (stop > at / 2) at = stop + 1;
    out.push(rest.slice(0, at)); rest = rest.slice(at);
  }
  out.push(rest);
  return out.map((part, i) => `${i ? '+' : `${n}:`} ${part}`);
}

async function sourceFiles(root) {
  const { stdout } = await exec('git', ['ls-files', '-z', '--', '.', ...['docs/**', '**/*.md', '.io/**', '.harness/**', '.codex/**', '.claude/**'].map((p) => `:(exclude,glob)${p}`)], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 15000 }).catch(() => ({ stdout: '' }));
  const byStem = new Map();
  for (const path of stdout.split('\0').filter(Boolean)) { const stem = basename(path).replace(/\.[^.]*$/, ''); byStem.set(stem, [...(byStem.get(stem) || []), path]); }
  return byStem;
}

// Lines of a declaration: to its closing brace, or to the ";" of a bodiless one, at most `limit` lines.
function declaration(lines, from, limit) {
  let depth = 0, opened = false;
  for (let i = from; i < lines.length && i < from + limit; i++) {
    for (const c of lines[i]) { if (c === '{') { depth++; opened = true; } else if (c === '}') depth--; }
    if ((opened && depth <= 0) || (!opened && /;\s*$/.test(lines[i]))) return [from, i];
  }
  return [from, Math.min(lines.length, from + limit) - 1];
}
// Every declaration of a name (overloads included), never a call of it.
const methodLines = (lines, method) => lines.flatMap((line, i) => {
  const m = new RegExp(`(^|[^A-Za-z0-9_.])${esc(method)}\\s*[(<]`).exec(line);
  return m && !/^\s*(?:\/\/|\*|return\b|import\b|if\b|throw\b)/.test(line) && !/(?:[=(,!&|?:{;}]|\bnew)\s*$/.test(line.slice(0, m.index + m[1].length)) && /\S/.test(line.slice(0, m.index + m[1].length)) ? [i] : [];
});

async function sourceExcerpts({ root, names, owned, size }) {
  if (!names.length) return { text: [], absent: [] };
  const byStem = await sourceFiles(root);
  const shown = new Map(), absent = new Set(), cache = new Map(), types = new Set();
  for (const name of names) {
    const [type, method] = name.split('.');
    const paths = byStem.get(type);
    if (!paths) { absent.add(type); continue; }
    if (COLLABORATOR.test(type)) types.add(type);
    const path = paths.find((p) => !/(?:^|\/)tests?\//.test(p)) || paths[0];
    if (!cache.has(path)) cache.set(path, (await readFile(join(root, path), 'utf8').catch(() => '')).split('\n'));
    const lines = cache.get(path), picked = shown.get(path) || new Set();
    const top = lines.findIndex((line) => new RegExp(`\\b(?:class|interface|record|enum|struct|trait|type)\\s+${esc(type)}\\b`).test(line));
    if (top >= 0) picked.add(top);
    if (method) {
      const found = methodLines(lines, method).slice(0, 3);
      if (!found.length) absent.add(name);
      for (const at of found) { const [a, b] = declaration(lines, at, size.code); for (let i = a; i <= b; i++) picked.add(i); }
    } else if (top >= 0 && owned.has(type)) { const [a, b] = declaration(lines, top, size.code); for (let i = a; i <= b; i++) picked.add(i); }
    shown.set(path, picked);
  }
  const uses = await usages({ root, types: [...types].filter((t) => owned.has(t)), limit: size.uses, own: byStem });
  const text = [...shown].filter(([, picked]) => picked.size).flatMap(([path, picked]) => {
    const list = [...picked].sort((a, b) => a - b).filter((i) => cache.get(path)[i].trim());
    return [`=== source ${path}`, ...list.map((i) => `${i + 1}: ${cache.get(path)[i].slice(0, 400)}`)];
  });
  return { text: [...text, ...(uses.length ? ['=== source lines that use or implement the assigned ports', ...uses] : [])], absent: [...absent] };
}

async function usages({ root, types, limit, own }) {
  if (!types.length) return [];
  const { stdout } = await exec('git', ['grep', '-n', '-I', '-w', '-F', ...types.flatMap((t) => ['-e', t]), '--', '.', ...['docs/**', '**/*.md', '.io/**', '.harness/**', '.codex/**', '.claude/**', '**/test/**', '**/tests/**'].map((p) => `:(exclude,glob)${p}`)], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 15000 }).catch(() => ({ stdout: '' }));
  const hits = stdout.split('\n').flatMap((line) => { const m = /^(.+?):(\d+):(.*)$/.exec(line); return m && !/^\s*(?:import|package|\/\/|\*)/.test(m[3]) ? [{ path: m[1], text: `${m[1]}:${m[2]}: ${m[3].trim().slice(0, 240)}`, code: m[3] }] : []; });
  const out = new Set();
  for (const type of types) {
    const list = hits.filter((h) => word(type).test(h.code) && !(own.get(type) || []).includes(h.path));
    const implementing = list.filter((h) => new RegExp(`(?:implements|extends|:)[^{]*\\b${esc(type)}\\b`).test(h.code));
    for (const h of [...implementing, ...list.filter((x) => !implementing.includes(x))].slice(0, limit)) out.add(h.text);
  }
  return [...out];
}

// -> { text, bytes } for the ids of one assignment.
export async function designReviewBundle({ root, assignment, preface = '' }) {
  const docs = [];
  for (const [logical, file] of Object.entries(assignment.documents || {})) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text !== null) docs.push({ logical, file, lines: (/(?:^|\/)requirements\.md$/.test(logical) ? fieldForm(text) : text).split('\n'), text });
  }
  let result = null;
  for (const size of SIZES) {
    result = await build({ root, assignment, docs, size, preface });
    if (result.bytes <= DESIGN_BUNDLE_TARGET_BYTES) break;
  }
  return result;
}

async function build({ root, assignment, docs, size, preface }) {
  const ids = assignment.required_ids || [], requirementIds = assignment.requirement_ids || [];
  const picks = new Map(docs.map((d) => [d, selection(d.lines)]));
  const isRequirements = (d) => /(?:^|\/)requirements\.md$/.test(d.logical);
  const design = docs.filter((d) => !isRequirements(d));
  const ownText = [], owned = new Set(), names = new Set();
  // 1. The rows an id owns, whole: its first cell names it, or it is the row that declares the port.
  for (const id of ids) {
    if (!/^[A-Z]+-\d+/.test(id)) for (const type of id.match(NAME) || []) owned.add(type.split('.')[0]);
    for (const d of design) d.lines.forEach((line, i) => {
      if (!word(id).test(ownerCell(line))) return;
      picks.get(d).whole(i); ownText.push(line);
    });
    for (const name of declaredNames(design.flatMap((d) => d.lines), id)) names.add(name);
  }
  const own = ownText.join('\n');
  for (const name of own.match(NAME) || []) {
    const [type, method] = name.split('.');
    if (method || COLLABORATOR.test(type)) names.add(name);
  }
  // 2. Caller rows: what each passes, around the names of the id it calls.
  for (const [id, callers] of Object.entries(assignment.caller_locations || {})) {
    const called = [id, ...declaredNames(design.flatMap((d) => d.lines), id)].flatMap((n) => [n, n.split('.')[0]]);
    const re = new RegExp([...new Set(called)].map((n) => word(n).source).join('|'), 'g');
    for (const { path, line } of callers) { const d = docs.find((x) => x.file === path); if (d?.lines[line - 1] !== undefined) picks.get(d).around(line - 1, re, size.around); }
  }
  // 3. Rows of the models and rules the own rows name.
  const models = [...new Set((own.match(NAME) || []).filter((n) => n.includes('.') && !COLLABORATOR.test(n.split('.')[0])))];
  const rules = [...new Set(own.match(/\b(?:INV|EX|AC)-\d+\b/g) || [])];
  for (const d of design) d.lines.forEach((line, i) => {
    if (!isRow(line) || picks.get(d).has(i)) return;
    const owner = ownerCell(line);
    const wanted = models.filter((m) => word(m.split('.')[0]).test(owner)).flatMap((m) => [m, m.split('.')[1]]);
    const re = new RegExp([...wanted, ...(wanted.length ? [] : rules.filter((r) => /담당 메서드|규칙/.test(line) || word(r).test(cells(line)[2] || '')))].map((n) => word(n).source).join('|') || '(?!)', 'g');
    if (re.test(line)) { re.lastIndex = 0; picks.get(d).around(i, re, Math.floor(size.around / 2)); }
  });
  // 4. Each requirement to trace: its section, its entry-point rows, and the head of every row that serves it.
  for (const d of docs.filter(isRequirements)) {
    const sections = headingRanges(d.text);
    // The rules an own row cites are whole; the rest of a traced section only has to show which outcome it asks for.
    d.lines.forEach((line, i) => { const first = line.match(ID_TOKEN)?.[0]; if (first && /^(?:INV|EX)-/.test(first) && rules.includes(first)) picks.get(d).whole(i); });
    for (const id of requirementIds) for (const s of sections.filter((x) => word(id).test(x.title))) for (let i = s.from - 1; i < s.to; i++) {
      const line = d.lines[i], first = line.match(ID_TOKEN)?.[0];
      if (line.trim() && !picks.get(d).has(i) && (i === s.from - 1 || /^- /.test(line) || first)) picks.get(d).head(i, Math.floor(size.around / 2));
    }
  }
  for (const id of requirementIds) for (const d of design) d.lines.forEach((line, i) => {
    if (!isRow(line) || !word(id).test(line)) return;
    if (word(id).test(ownerCell(line))) picks.get(d).whole(i); else if (/AS-\d+/.test(ownerCell(line))) picks.get(d).around(i, word(id), size.around);
  });
  // 5. Any other line that names an assigned id.
  for (const id of ids) for (const d of design) {
    let left = 2;
    d.lines.forEach((line, i) => { if (left > 0 && !picks.get(d).has(i) && word(id).test(line)) { left--; picks.get(d).around(i, word(id), Math.floor(size.around / 2)); } });
  }
  const code = await sourceExcerpts({ root, names: [...names], owned, size });
  const text = [
    ...(preface ? [preface.trimEnd()] : []),
    '=== how to read the rest',
    'Below are the lines Harness collected for your ids. "N:" is the line number in the named file, a "+" line continues the line above, "…" marks text left out of a long row. A line shown here counts as opened: cite it as <path>:<N>, and do not open or search it again.',
    ...docs.flatMap((d) => { const lines = picks.get(d).render(); return lines.length ? [`=== ${d.logical}${d.file.endsWith(d.logical) && !d.file.includes('/.io/') ? '' : ` (read from ${d.file})`}`, ...lines] : []; }),
    ...code.text,
    ...(code.absent.length ? ['=== names in your rows without a source file or method of that name (new in this design, unless a row says they exist)', code.absent.join(', ')] : []),
  ].join('\n') + '\n';
  return { text, bytes: bytes(text) };
}

// Line ranges of the bundle, each small enough for one uncut output.
export function bundleRanges(text) {
  const lines = text.replace(/\n$/, '').split('\n'), out = [];
  let from = 0, size = 0;
  lines.forEach((line, i) => { const n = bytes(line) + 1; if (i > from && size + n > DESIGN_BUNDLE_RANGE_BYTES) { out.push([from + 1, i]); from = i; size = 0; } size += n; });
  out.push([from + 1, lines.length]);
  return out;
}
