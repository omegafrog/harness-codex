// Section index of a large Markdown document, so workers read chapters by line range instead of the whole file.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sectionPaths } from './document-change-map.mjs';

export const INDEX_THRESHOLD_BYTES = 40 * 1024;
export const READ_DENY_BYTES = 100 * 1024;
const RENDER_LIMIT = 6 * 1024;
const OUTLINE_LIMIT = 1024;
const kb = (bytes) => (bytes / 1024).toFixed(1);

// Heading tree in document order: { path, depth, start, end, bytes } with 1-based inclusive lines; a section ends before the
// next heading of any level, so ranges never overlap. Fences are handled by sectionPaths.
export function documentIndex(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const names = sectionPaths(lines);
  const sections = [];
  lines.forEach((line, i) => {
    if (i && names[i] === names[i - 1]) { sections.at(-1).end = i + 1; sections.at(-1).bytes += Buffer.byteLength(line) + 1; return; }
    const depth = /^ {0,3}(#{1,6})\s/.exec(line)?.[1].length ?? 0;
    sections.push({ path: names[i], depth, start: i + 1, end: i + 1, bytes: Buffer.byteLength(line) + 1 });
  });
  return { lines: lines.length, sections };
}

const pathText = (path) => path.split(' > ').map((part, i, all) => (i === all.length - 1 ? part : part.replace(/^#+\s*/, ''))).join(' > ');

export function renderDocumentIndex(index, { path = '<path>', maxDepth = 3, limit = RENDER_LIMIT } = {}) {
  const out = [];
  let size = 0, hidden = 0;
  for (const s of index.sections) {
    const line = `L${s.start}-${s.end} ${kb(s.bytes)}KB ${pathText(s.path)}`;
    if (s.depth > maxDepth || size + line.length + 1 > limit) { hidden += 1; continue; }
    out.push(line);
    size += line.length + 1;
  }
  if (hidden) out.push(`+${hidden} deeper sections: search '^#' in ${path} with Grep (-n)`);
  return out.join('\n');
}

// Top-level outline for the stage input: depth <= 2 headings with their line ranges, at most `limit` characters.
export function documentOutline(index, limit = OUTLINE_LIMIT) {
  const out = [];
  let size = 0;
  for (const s of index.sections.filter((item) => item.depth && item.depth <= 2)) {
    const line = `L${s.start}-${s.end} ${pathText(s.path).split(' > ').at(-1).slice(0, 60)}`;
    if (size + line.length + 1 > limit - 40) { out.push('...'); break; }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

const indexDirFor = (file) => {
  for (let dir = dirname(resolve(file)); ; dir = dirname(dir)) {
    // A file inside .io (an execution's upstream delta) gets that session's index, not a nested .io/.io.
    if (basename(dir) === '.io') return join(dir, 'runtime/document-index');
    if (existsSync(join(dir, '.io'))) return join(dir, '.io/runtime/document-index');
    if (dirname(dir) === dir) return join(tmpdir(), 'harness-document-index');
  }
};

// Writes (once per content hash) the full index next to the session files and returns its facts, or null for a missing file.
export function ensureDocumentIndexFile(file, { dir } = {}) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const sha = createHash('sha256').update(text).digest('hex');
  const target = join(dir ?? indexDirFor(file), `${sha}.txt`);
  const index = documentIndex(text);
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${file} (${Buffer.byteLength(text)} bytes, ${index.lines} lines)\n${renderDocumentIndex(index, { path: file })}\n`, { mode: 0o600 });
  }
  return { bytes: Buffer.byteLength(text), lines: index.lines, index_path: target, outline: documentOutline(index) };
}

// One line per large document naming its index file; '' when none is large.
export function documentIndexLines(files, { threshold = INDEX_THRESHOLD_BYTES } = {}) {
  const lines = [];
  for (const file of [...new Set(files || [])]) {
    try { if (!/\.md$/i.test(file) || statSync(file).size < threshold) continue; } catch { continue; }
    const info = ensureDocumentIndexFile(file);
    if (info) lines.push(`${file} is large (${kb(info.bytes)} KB): section index at ${info.index_path}; read only the sections you need by line range.`);
  }
  return lines.join('\n');
}

const TEXT_DOCUMENT = /\.(md|markdown|txt|json|jsonl|ya?ml|puml|csv|log|xml|html?)$/i;

// The Read tool refuses a range over 25,000 tokens. Estimate: ASCII about 3 characters a token, other characters (Korean)
// about 1.5 tokens each, plus the line-number prefix; calibrated on refused reads of Korean design tables.
export const READ_RANGE_TOKENS = 21000;
const lineTokens = (line) => { let other = 0; for (const ch of line) if (ch.charCodeAt(0) > 127) other++; return (line.length - other) / 3 + other * 1.5 + 3; };
const DEFAULT_READ_LINES = 2000;

// The Reads that cover lines from..end of a text, each within READ_RANGE_TOKENS: [{ offset, limit }]. A line over one Read alone
// gets a range of its own, marked over.
export function readRanges(lines, from = 1) {
  const ranges = [];
  for (let start = from; start <= lines.length;) {
    let tokens = 0, end = start - 1;
    while (end < lines.length && (end < start || tokens + lineTokens(lines[end]) <= READ_RANGE_TOKENS)) tokens += lineTokens(lines[end++]);
    ranges.push({ offset: start, limit: end - start + 1, ...(tokens > READ_RANGE_TOKENS ? { over: true } : {}) });
    start = end + 1;
  }
  return ranges;
}

export function oversizedRangeDenial(path, input) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  const lines = text.split('\n');
  const from = Math.max(1, Number(input?.offset) || 1);
  const count = Math.max(1, Number(input?.limit) || DEFAULT_READ_LINES);
  const last = Math.min(lines.length, from + count - 1);
  let tokens = 0, fit = from - 1;
  for (let n = from; n <= last; n++) {
    tokens += lineTokens(lines[n - 1]);
    if (tokens <= READ_RANGE_TOKENS) fit = n;
  }
  if (tokens <= READ_RANGE_TOKENS) return null;
  if (fit < from) return `Harness: line ${from} of ${path} alone is over one Read; find what you need in it with the Grep tool (output_mode content, -n) instead.`;
  return `Harness: lines ${from}-${last} of ${path} are about ${Math.round(tokens)} tokens, over one Read. Read offset ${from} limit ${fit - from + 1} (lines ${from}-${fit}) now, then continue from line ${fit + 1} only if you need more.`;
}

export function largeReadDenial(path, input) {
  // Only text documents: images, PDFs and notebooks are read whole by design.
  if (!TEXT_DOCUMENT.test(path)) return null;
  let size;
  try { size = statSync(path).size; } catch { return null; }
  if (input?.offset != null || input?.limit != null || size <= READ_DENY_BYTES) return size > READ_RANGE_TOKENS ? oversizedRangeDenial(path, input) : null;
  const info = /\.(md|markdown)$/i.test(path) ? ensureDocumentIndexFile(path) : null;
  const headings = `the Grep tool with pattern '^#', output_mode content, -n on ${path}`;
  if (!/\.(md|markdown)$/i.test(path)) {
    let first = null;
    try { first = readRanges(readFileSync(path, 'utf8').split('\n'))[0]; } catch {}
    return `Harness: ${path} is ${Math.round(size / 1024)} KB, over one Read. Find the part you need with the Grep tool (output_mode content, -n) and read only that with offset/limit${first && !first.over ? `, or read it in order starting with Read offset 1 limit ${first.limit}` : ''}.`;
  }
  const where = info ? `Read its section index at ${info.index_path} (or use ${headings})` : `Find its sections with ${headings}`;
  return `Harness: ${path} is ${Math.round(size / 1024)} KB. ${where} and read only the sections you need with offset/limit.`;
}

// context.workspace.document_index: { relative path: { bytes, lines, index_path, outline } } for documents over the threshold.
export function workspaceDocumentIndex(root, relativePaths, { threshold = INDEX_THRESHOLD_BYTES } = {}) {
  const out = {};
  for (const rel of relativePaths) {
    const file = join(root, rel);
    try { if (!/\.md$/i.test(rel) || statSync(file).size < threshold) continue; } catch { continue; }
    const info = ensureDocumentIndexFile(file, { dir: join(root, '.io/runtime/document-index') });
    if (info) out[rel] = { bytes: info.bytes, lines: info.lines, index_path: info.index_path, outline: info.outline };
  }
  return out;
}
