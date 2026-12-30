import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { documentChangeMap } from './document-change-map.mjs';
import { requirementsOnlyInput } from './requirements-review.mjs';
import { sessionOutputPath } from './session-output.mjs';

const run = promisify(execFile);
const MAX_FILES = 12;
const MAX_NOTE_BYTES = 4000;
const MAX_DELTA_BYTES = 400 * 1024;
const NOTE_FILE_CAP = 12;
const SHA = /^[0-9a-f]{40}$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const git = async (root, args) => (await run('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;

function parseDiff(text) {
  const files = [];
  let file = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { file = { before: undefined, after: undefined, hunks: [], header: /^diff --git a\/(.+) b\/(.+)$/.exec(line) }; files.push(file); continue; }
    if (!file) continue;
    if (!file.hunks.length && line.startsWith('--- ')) { file.before = patchPath(line.slice(4), 'a/'); continue; }
    if (!file.hunks.length && line.startsWith('+++ ')) { file.after = patchPath(line.slice(4), 'b/'); continue; }
    const hunk = HUNK.exec(line);
    if (hunk) {
      const [, oldStart, oldCount, newStart, newCount] = hunk;
      file.hunks.push({ before: [Number(oldStart), Number(oldCount ?? 1)], after: [Number(newStart), Number(newCount ?? 1)] });
      continue;
    }
  }
  return files;
}

function patchPath(header, prefix) {
  if (header === '/dev/null') return null;
  // Git quotes paths with special characters; don't interpret an unfamiliar header as a path.
  const path = header.startsWith(prefix) ? header.slice(prefix.length).replace(/\t$/, '') : '';
  return path && !path.includes('\t') ? path : undefined;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const LONG_LINE = 300;
const CONTEXT_WORDS = 3;
const PAIR_MIN_OVERLAP = 0.5;
const PAIR_BUDGET = 250000;
const CELL_SPLIT = /(?<!\\)\|/;
const words = (text) => text.split(/\s+/).filter(Boolean);

function tableCells(line) {
  const text = line.trim();
  if (!text.startsWith('|')) return null;
  return text.replace(/^\|/, '').replace(/\|$/, '').split(CELL_SPLIT).map((cell) => cell.trim());
}

function overlap(a, b) {
  const counts = new Map();
  for (const w of a) counts.set(w, (counts.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of b) { const n = counts.get(w); if (n) { common++; counts.set(w, n - 1); } }
  return common / Math.max(a.length, b.length, 1);
}

// Word diff as [kind, word] ops (kind: '=', '-', '+'); LCS over the span between the common prefix and suffix.
function wordOps(a, b) {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length, eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const midA = a.slice(lo, ea), midB = b.slice(lo, eb);
  const ops = a.slice(0, lo).map((w) => ['=', w]);
  if (midA.length * midB.length > 4_000_000) {
    ops.push(...midA.map((w) => ['-', w]), ...midB.map((w) => ['+', w]));
  } else {
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * width + j] = midA[i] === midB[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) { ops.push(['=', midA[i]]); i++; j++; }
      else if (i < midA.length && (j === midB.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) ops.push(['-', midA[i++]]);
      else ops.push(['+', midB[j++]]);
    }
  }
  ops.push(...a.slice(ea).map((w) => ['=', w]));
  return ops;
}

// Compact inline form: [-old words-]{+new words+} with a few unchanged words around each change.
function inlineDiff(a, b) {
  const ops = wordOps(a, b);
  if (!ops.some(([kind]) => kind !== '=')) return '';
  const keep = new Array(ops.length).fill(false);
  ops.forEach(([kind], index) => {
    if (kind === '=') return;
    for (let k = Math.max(0, index - CONTEXT_WORDS); k <= Math.min(ops.length - 1, index + CONTEXT_WORDS); k++) keep[k] = true;
  });
  const parts = [];
  let index = 0;
  while (index < ops.length) {
    if (!keep[index]) { if (parts.length && parts.at(-1) !== '…') parts.push('…'); while (index < ops.length && !keep[index]) index++; continue; }
    if (ops[index][0] === '=') { parts.push(ops[index++][1]); continue; }
    const kind = ops[index][0];
    const run = [];
    while (index < ops.length && ops[index][0] === kind) run.push(ops[index++][1]);
    parts.push(kind === '-' ? `[-${run.join(' ')}-]` : `{+${run.join(' ')}+}`);
  }
  return parts.join(' ');
}

function changedLine(oldLine, newLine) {
  const oldCells = tableCells(oldLine), newCells = tableCells(newLine);
  const key = clip((newCells ?? words(newLine))[0]?.replace(/\s+/g, ' ') ?? '', 80);
  if (oldCells && newCells && oldCells.length === newCells.length) {
    const changes = [];
    oldCells.forEach((cell, index) => {
      if (cell === newCells[index]) return;
      changes.push(`c${index + 1}: ${inlineDiff(words(cell), words(newCells[index]))}`);
    });
    if (changes.length) return `~ ${key}: ${changes.join(' | ')}`;
  }
  const diff = inlineDiff(words(oldLine), words(newLine));
  return diff ? `~ ${key}: ${diff}` : null;
}

// Pairs each long removed line with the added line of the same first table cell, else the most similar one.
function pairLines(removed, added) {
  const pairs = new Map();
  const taken = new Set();
  const longAdded = added.map((line, index) => ({ line, index })).filter((item) => item.line.length > LONG_LINE);
  const firstCell = (line) => (tableCells(line) ?? [])[0];
  const byKey = new Map();
  for (const item of longAdded) { const k = firstCell(item.line); if (k) (byKey.get(k) ?? byKey.set(k, []).get(k)).push(item); }
  const longRemoved = removed.map((line, index) => ({ line, index })).filter((item) => item.line.length > LONG_LINE);
  const similar = longRemoved.length * longAdded.length <= PAIR_BUDGET;
  for (const item of longRemoved) {
    const tokens = words(item.line);
    const candidates = (byKey.get(firstCell(item.line)) ?? []).filter((c) => !taken.has(c.index));
    const pool = candidates.length ? candidates : similar ? longAdded.filter((c) => !taken.has(c.index)) : [];
    let best = null, bestScore = 0;
    for (const c of pool) {
      const score = overlap(tokens, words(c.line));
      if (score > bestScore) { best = c; bestScore = score; }
    }
    if (best && bestScore >= PAIR_MIN_OVERLAP && best.line !== item.line) {
      const text = changedLine(item.line, best.line);
      if (text) { pairs.set(item.index, text); taken.add(best.index); }
    }
  }
  return { pairs, taken };
}

function sectionLines(removed, added) {
  const { pairs, taken } = pairLines(removed, added);
  const lines = [];
  removed.forEach((line, index) => lines.push(pairs.has(index) ? pairs.get(index) : `- ${line}`));
  added.forEach((line, index) => { if (!taken.has(index)) lines.push(`+ ${line}`); });
  return lines.join('\n');
}

function deltaMarkdown(maps, sinceSha) {
  const head = `# Upstream delta since ${sinceSha.slice(0, 7)}\n\nRemoved lines start with "- ", added lines with "+ ". A long line changed in place (e.g. one table row) is one "~ <row key>: " line that shows only the changed words as [-old-]{+new+} with a few words of context ("…" between distant changes); table rows are diffed per cell and name the cell as c<column number>. Grouped by file, then section path.\n`;
  let size = Buffer.byteLength(head);
  const out = [head];
  const omitted = [];
  for (const map of maps) {
    const fileHead = `\n## ${map.path} (${map.status})\n`;
    let opened = false;
    for (const { section, removed, added } of map.sections) {
      const block = `\nSection: ${section}\n${sectionLines(removed, added)}\n`;
      const bytes = Buffer.byteLength(block) + (opened ? 0 : Buffer.byteLength(fileHead));
      if (omitted.length || size + bytes > MAX_DELTA_BYTES) { omitted.push(`${map.path}: ${section}`); continue; }
      if (!opened) { out.push(fileHead); opened = true; }
      out.push(block); size += bytes;
    }
  }
  if (omitted.length) out.push(`\nnot shown: ${omitted.join('; ')}; read them in the document.\n`);
  return out.join('');
}

function renderNote(maps, sinceSha, deltaPath, secCap, idCap) {
  const rows = maps.slice(0, NOTE_FILE_CAP).map((map) => {
    const names = map.sections.map((item) => clip(item.section, 80));
    const secs = names.slice(0, secCap).join('; ') + (names.length > secCap ? `${names.length > 0 && secCap ? '; ' : ''}+${names.length - secCap} more in the delta file` : '');
    const ids = map.ids.slice(0, idCap).join(', ') + (map.ids.length > idCap ? `${idCap ? ', ' : ''}+${map.ids.length - idCap} more` : '');
    return `- ${map.path} (${map.status}): sections [${secs}]; ids [${ids}]`;
  });
  if (maps.length > NOTE_FILE_CAP) rows.push(`- +${maps.length - NOTE_FILE_CAP} more files in the delta file`);
  const where = deltaPath
    ? `The full removed/added lines of every changed section are in ${deltaPath}. Read that file instead of running git diff or re-reading whole documents; open a full document only for a section you must edit or whose dependency the delta does not settle.`
    : 'Start with the listed sections and ids, including deleted ones. Verify their dependencies and open the full document only for a section you must edit or whose dependency this list does not settle.';
  return `Upstream documents changed since your previous completion (commit ${sinceSha.slice(0, 7)}). The list is confined to the committed document diff.\n${rows.join('\n')}\n\n${where}`;
}

// Never gives up on document shape; falls back only when Git itself fails. Writes the full delta when root and executionId are given.
export async function designChangeNote({ root, planSetId, sinceSha, executionId = null, stageId = 'tactical-design' }) {
  if (!SHA.test(sinceSha ?? '') || !/^[\w.-]+$/.test(planSetId ?? '') || ['.', '..'].includes(planSetId)) return '';
  const fallback = (reason) => `Upstream document scope is incomplete (commit ${sinceSha.slice(0, 7)}): ${reason}. Re-read all relevant upstream documents and validate their dependencies; do not assume unlisted sections or ids are unchanged.`;
  try {
    const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
    const out = await git(root, ['-c', 'core.quotepath=off', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', sinceSha, head, '--', `docs/specs/${planSetId}`, `docs/implementation/${planSetId}`]);
    if (!out.trim()) return '';
    const maps = [];
    for (const file of parseDiff(out)) {
      const { before, after, hunks } = file;
      const same = file.header && file.header[1] === file.header[2] ? file.header[1] : undefined;
      const oldPath = before === undefined ? (hunks.length ? undefined : same) : before;
      const newPath = after === undefined ? (hunks.length ? undefined : same) : after;
      const path = newPath ?? oldPath;
      if (!path || requirementsOnlyInput(path, stageId)) continue;
      const [oldContent, newContent] = await Promise.all([oldPath ? git(root, ['show', `${sinceSha}:${oldPath}`]) : null, newPath ? git(root, ['show', `${head}:${newPath}`]) : null]);
      maps.push(documentChangeMap({ path, before: oldContent, after: newContent, hunks }));
    }
    if (!maps.length) return parseDiff(out).length ? '' : fallback('unknown patch format');
    let deltaPath = null;
    if (executionId && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(executionId)) {
      deltaPath = sessionOutputPath(root, `runtime/executions/${executionId}/upstream-delta.md`);
      await mkdir(dirname(deltaPath), { recursive: true });
      await writeFile(deltaPath, deltaMarkdown(maps, sinceSha), { mode: 0o600 });
      await chmod(deltaPath, 0o600);
    }
    for (const [secCap, idCap] of [[6, 12], [3, 6], [1, 3], [0, 0]]) {
      const note = renderNote(maps, sinceSha, deltaPath, secCap, idCap);
      if (Buffer.byteLength(note) <= MAX_NOTE_BYTES) return note;
    }
    return renderNote(maps.map((map) => ({ ...map, path: clip(map.path, 60) })), sinceSha, deltaPath, 0, 0).slice(0, MAX_NOTE_BYTES);
  } catch {
    return fallback('the Git comparison could not be read');
  }
}

const NOTE_HEAD = /^Upstream documents changed since your previous completion \(commit ([0-9a-f]{7,40})\)/, NOTE_TAIL = /^The full removed\/added lines of every changed section are in (\S+)/;
// A run that carries the feedback of cancelled attempts carries their change notes too, each pointing at the file of its own attempt. They
// give way to one note made now, from the documents as they are.
export async function refreshChangeNote(feedback, { root, planSetId, executionId, stageId }) {
  if (typeof feedback !== 'string' || !planSetId) return feedback;
  const parts = feedback.split('\n\n'), notes = parts.filter((part) => NOTE_HEAD.test(part));
  if (!notes.length || (notes.length === 1 && parts.some((part) => NOTE_TAIL.exec(part)?.[1].includes(`/${executionId}/`)))) return feedback;
  const since = await git(root, ['rev-parse', '--verify', `${NOTE_HEAD.exec(notes[0])[1]}^{commit}`]).then((sha) => sha.trim(), () => null);
  if (!since) return feedback;
  const note = await designChangeNote({ root, planSetId, sinceSha: since, executionId, stageId });
  return [...parts.filter((part) => !NOTE_HEAD.test(part) && !NOTE_TAIL.test(part)), ...(note ? [note] : [])].join('\n\n');
}
