// Whether a ticket review that passed for earlier design documents still stands for the current ones: it does while no changed
// line concerns something the ticket names. The earlier text is the committed version whose hash the review recorded; without
// it, or when a change cannot be tied to any id or name, the ticket is reviewed again.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const MAX_VERSIONS = 40;
// Ids, type names with at least two humps (ports, services, tables' classes) and endpoint paths.
const NAME = /\b[A-Z][A-Z0-9]*-\d+[a-z]?\b|\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b|\/api\/[A-Za-z0-9/_-]+/g;
const namesIn = (text) => [...new Set(String(text).match(NAME) ?? [])];
const isRow = (line) => line.trimStart().startsWith('|');

// The committed text of `path` whose hash is `digest`, or null.
export function committedText(root, path, digest) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    for (const commit of git('log', `-n${MAX_VERSIONS}`, '--format=%H', '--', path).toString('utf8').split('\n').filter(Boolean)) {
      let content;
      try { content = git('show', `${commit}:${path}`); } catch { continue; }
      if (sha(content) === digest) return content.toString('utf8');
    }
  } catch { /* not a repository */ }
  return null;
}

// Changed blocks of two texts as [{ removed: [line index], added: [line index] }], from a longest common subsequence of lines.
function changedBlocks(before, after) {
  let start = 0; let endA = before.length; let endB = after.length;
  while (start < endA && start < endB && before[start] === after[start]) start += 1;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) { endA -= 1; endB -= 1; }
  const n = endA - start; const m = endB - start;
  if (!n && !m) return [];
  const width = m + 1; const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) {
    table[i * width + j] = before[start + i] === after[start + j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const blocks = []; let block = null; let i = 0; let j = 0;
  const open = () => { if (!block) blocks.push(block = { removed: [], added: [] }); return block; };
  while (i < n || j < m) {
    if (i < n && j < m && before[start + i] === after[start + j]) { block = null; i += 1; j += 1; }
    else if (j >= m || (i < n && table[(i + 1) * width + j] >= table[i * width + j + 1])) { open().removed.push(start + i); i += 1; }
    else { open().added.push(start + j); j += 1; }
  }
  return blocks;
}

const headingNames = (lines, index) => {
  for (let i = index; i >= 0; i -= 1) if (/^#{1,6}\s/.test(lines[i])) return namesIn(lines[i]);
  return [];
};
// A row's key: the ids or names of its first cell, else of the second (a table that starts with the context).
const cellNames = (line) => { const cells = line.split('|'); const first = namesIn(cells[1]); return first.length ? first : namesIn(cells[2] ?? ''); };
// The words only one of two versions of a line has, with what stands next to them kept together.
function changedWords(a, b) {
  const count = (line) => { const map = new Map(); for (const word of line.split(/[\s|]+/).filter(Boolean)) map.set(word, (map.get(word) ?? 0) + 1); return map; };
  const left = count(a); const right = count(b);
  return [...new Set([...left.keys(), ...right.keys()])].filter((word) => (left.get(word) ?? 0) !== (right.get(word) ?? 0)).join(' ');
}

// What the difference between two texts is about: a Set of ids and names, or null when a changed line names nothing.
export function changedSubjects(beforeText, afterText) {
  const before = String(beforeText).split('\n').map((line) => line.trimEnd());
  const after = String(afterText).split('\n').map((line) => line.trimEnd());
  if (before.length * after.length > 40e6) return null;
  const subjects = new Set();
  const whole = (lines, index) => {
    if (!lines[index].trim()) return true;
    const own = namesIn(lines[index]);
    const names = own.length ? own : headingNames(lines, index);
    names.forEach((name) => subjects.add(name));
    return names.length > 0;
  };
  for (const { removed, added } of changedBlocks(before, after)) {
    // Rows edited in place: the subject is the row's own key and the words that differ, not everything else the row mentions.
    if (removed.length === added.length && removed.every((a, k) => isRow(before[a]) && isRow(after[added[k]]) && cellNames(before[a]).join() === cellNames(after[added[k]]).join())) {
      for (const [k, a] of removed.entries()) {
        const names = [...cellNames(before[a]), ...namesIn(changedWords(before[a], after[added[k]]))];
        if (!names.length) return null;
        names.forEach((name) => subjects.add(name));
      }
      continue;
    }
    if (!removed.every((index) => whole(before, index)) || !added.every((index) => whole(after, index))) return null;
  }
  return subjects;
}

const cites = (body, name) => {
  const at = new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`);
  return at.test(body);
};

// Judges carried passes of one snapshot; `current(path)` returns the current text. Subjects are computed once per document version.
export function ticketCarry({ root, current }) {
  const cache = new Map();
  const subjectsOf = async (path, digest) => {
    const key = `${path}\n${digest}`;
    if (!cache.has(key)) {
      const before = committedText(root, path, digest);
      cache.set(key, before === null ? null : changedSubjects(before, await current(path)));
    }
    return cache.get(key);
  };
  // The paths that changed without concerning the ticket, or null when the review no longer stands.
  return async ({ plan, recorded, inputs }) => {
    const paths = Object.keys(inputs);
    if (recorded?.[plan.path] !== inputs[plan.path] || paths.length !== Object.keys(recorded).length || !paths.every((path) => Object.hasOwn(recorded, path))) return null;
    const changed = paths.filter((path) => recorded[path] !== inputs[path]);
    for (const path of changed) {
      const subjects = await subjectsOf(path, recorded[path]);
      if (!subjects || [...subjects].some((name) => cites(plan.body ?? '', name))) return null;
    }
    return changed;
  };
}
