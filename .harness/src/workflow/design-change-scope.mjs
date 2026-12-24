import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { documentChangeMap } from './document-change-map.mjs';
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

function deltaMarkdown(maps, sinceSha) {
  const head = `# Upstream delta since ${sinceSha.slice(0, 7)}\n\nRemoved lines start with "- ", added lines with "+ ". Grouped by file, then section path.\n`;
  let size = Buffer.byteLength(head);
  const out = [head];
  const omitted = [];
  for (const map of maps) {
    const fileHead = `\n## ${map.path} (${map.status})\n`;
    let opened = false;
    for (const { section, removed, added } of map.sections) {
      const block = `\nSection: ${section}\n${removed.map((l) => `- ${l}`).join('\n')}${removed.length && added.length ? '\n' : ''}${added.map((l) => `+ ${l}`).join('\n')}\n`;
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
export async function designChangeNote({ root, planSetId, sinceSha, executionId = null }) {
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
      if (!path) continue;
      const [oldContent, newContent] = await Promise.all([oldPath ? git(root, ['show', `${sinceSha}:${oldPath}`]) : null, newPath ? git(root, ['show', `${head}:${newPath}`]) : null]);
      maps.push(documentChangeMap({ path, before: oldContent, after: newContent, hunks }));
    }
    if (!maps.length) return fallback('unknown patch format');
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
