import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAX_FILES = 12;
const MAX_SECTIONS = 20;
const MAX_IDS = 40;
const MAX_BYTES = 3000;
const SHA = /^[0-9a-f]{40}$/;
const ID_PATTERN = /\b(?:AS|BIZ|INV|EX|AC|CON)-\d+\b/g;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const git = async (root, args) => (await run('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;

function parseDiff(text) {
  const files = [];
  let file = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { file = { before: undefined, after: undefined, hunks: [], ids: new Set() }; files.push(file); continue; }
    if (!file) continue;
    if (!file.hunks.length && line.startsWith('--- ')) { file.before = patchPath(line.slice(4), 'a/'); continue; }
    if (!file.hunks.length && line.startsWith('+++ ')) { file.after = patchPath(line.slice(4), 'b/'); continue; }
    const hunk = HUNK.exec(line);
    if (hunk) {
      const [, oldStart, oldCount, newStart, newCount] = hunk;
      file.hunks.push({ before: [Number(oldStart), Number(oldCount ?? 1)], after: [Number(newStart), Number(newCount ?? 1)] });
      continue;
    }
    if (file.hunks.length && (line[0] === '+' || line[0] === '-')) for (const id of line.match(ID_PATTERN) ?? []) file.ids.add(id);
  }
  return files;
}

function patchPath(header, prefix) {
  if (header === '/dev/null') return null;
  // Git quotes paths with special characters; don't interpret an unfamiliar header as a path.
  const path = header.startsWith(prefix) ? header.slice(prefix.length).replace(/\t$/, '') : '';
  return path && !path.includes('\t') ? path : undefined;
}

function sectionsFor(content, ranges) {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let heading = null;
  let fence = null;
  const counts = new Map();
  const fenceLines = new Set();
  const sections = lines.map((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = null;
        fenceLines.add(index);
      }
    } else if (marker) {
      fence = marker[1];
      fenceLines.add(index);
    } else if (/^ {0,3}#{1,6}\s+\S/.test(line)) {
      heading = line.trim();
      counts.set(heading, (counts.get(heading) ?? 0) + 1);
    }
    return heading;
  });
  const found = new Set();
  for (const [start, count] of ranges) {
    if (count === 0) continue;
    if (start < 1 || start + count - 1 > lines.length) return null;
    for (let i = start - 1; i < start + count - 1; i += 1) {
      if (sections[i] === null || counts.get(sections[i]) !== 1 || fenceLines.has(i)) return null;
      found.add(sections[i]);
    }
  }
  return [...found];
}

export async function designChangeNote({ root, planSetId, sinceSha }) {
  if (!SHA.test(sinceSha ?? '') || !/^[\w.-]+$/.test(planSetId ?? '') || ['.', '..'].includes(planSetId)) return '';
  const fallback = (reason) => `Upstream document scope is incomplete (commit ${sinceSha.slice(0, 7)}): ${reason}. Re-read all relevant upstream documents and validate their dependencies; do not assume unlisted sections or ids are unchanged.`;
  try {
    const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
    const out = await git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', sinceSha, head, '--', `docs/specs/${planSetId}`, `docs/implementation/${planSetId}`]);
    if (!out.trim()) return '';
    const files = parseDiff(out);
    if (!files.length || files.length > MAX_FILES) return fallback('too many files or unknown patch format');
    const rows = [];
    for (const { before, after, hunks, ids } of files) {
      if (before === undefined || after === undefined || (!before && !after) || (before && after && before !== after) || !hunks.length) return fallback('a path or change could not be mapped');
      const [oldContent, newContent] = await Promise.all([before ? git(root, ['show', `${sinceSha}:${before}`]) : '', after ? git(root, ['show', `${head}:${after}`]) : '']);
      const oldSections = sectionsFor(oldContent, hunks.map((hunk) => hunk.before));
      const newSections = sectionsFor(newContent, hunks.map((hunk) => hunk.after));
      if (!oldSections || !newSections) return fallback('a changed range could not be mapped to a section');
      if (oldSections.length + newSections.length > MAX_SECTIONS || ids.size > MAX_IDS) return fallback('too many sections or ids');
      rows.push(`${after ?? before}${after ? '' : ' (deleted)'}: before sections [${oldSections.join(', ')}]; after sections [${newSections.join(', ')}]; ids [${[...ids].join(', ')}]`);
    }
    const header = `Upstream documents changed since your previous completion (commit ${sinceSha.slice(0, 7)}). The list is confined to the committed document diff.`;
    const rule = 'Start with the listed sections and ids, including deleted ones. Verify their dependencies and use the full relevant documents if the scope is uncertain.';
    const note = `${header}\n${rows.join('\n')}\n\n${rule}`;
    return Buffer.byteLength(note) <= MAX_BYTES ? note : fallback('the summary exceeds its byte budget');
  } catch {
    return fallback('the Git comparison could not be read');
  }
}
