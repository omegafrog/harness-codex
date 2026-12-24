// Section index of a large Markdown document, so workers read chapters by line range instead of the whole file.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  if (hidden) out.push(`+${hidden} deeper sections: grep -n '^#' ${path}`);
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

export function largeReadDenial(path, input) {
  if (input?.offset != null || input?.limit != null) return null;
  // Only text documents: images, PDFs and notebooks are read whole by design.
  if (!TEXT_DOCUMENT.test(path)) return null;
  let size;
  try { size = statSync(path).size; } catch { return null; }
  if (size <= READ_DENY_BYTES) return null;
  const info = /\.(md|markdown)$/i.test(path) ? ensureDocumentIndexFile(path) : null;
  const where = info ? `Read its section index at ${info.index_path} (or \`grep -n '^#' ${path}\`)` : /\.(md|markdown)$/i.test(path) ? `Read its section index with \`grep -n '^#' ${path}\`` : 'Find the part you need with grep -n';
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
