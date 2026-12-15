import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAX_FILES = 12;
const MAX_SECTIONS = 20;
const MAX_IDS = 40;
const MAX_BYTES = 3000;
const ID_PATTERN = /\b(?:AS|BIZ|INV|EX|AC|CON)-\d+\b/g;

const git = async (root, args) => (await run('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;

function parseDiff(text) {
  const files = [];
  let file = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { file = { path: null, hunks: [], ids: new Set() }; files.push(file); continue; }
    if (!file) continue;
    if (line.startsWith('+++ ')) { if (line !== '+++ /dev/null') file.path = line.slice(4).replace(/^b\//, ''); continue; }
    if (line.startsWith('--- ')) { if (!file.path && line !== '--- /dev/null') file.path = line.slice(4).replace(/^a\//, ''); continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) { file.hunks.push(Number(hunk[1]) + (hunk[2] === '0' ? 0 : 0)); continue; }
    if (line[0] === '+' || line[0] === '-') for (const id of line.match(ID_PATTERN) ?? []) file.ids.add(id);
  }
  return files.filter((item) => item.path);
}

function sectionsFor(content, starts) {
  const lines = content.split('\n');
  const found = new Set();
  for (const start of starts) {
    for (let i = Math.min(Math.max(start, 1), lines.length) - 1; i >= 0; i -= 1) {
      if (/^#{1,6}\s+\S/.test(lines[i])) { found.add(lines[i].trim()); break; }
    }
  }
  return [...found];
}

const capped = (items, max) => (items.length > max ? `${items.slice(0, max).join(', ')}, +${items.length - max} more` : items.join(', '));

export async function designChangeNote({ root, planSetId, sinceSha }) {
  try {
    if (typeof sinceSha !== 'string' || !/^[0-9a-f]{40}$/.test(sinceSha) || !planSetId || /[^\w.-]/.test(String(planSetId))) return '';
    const out = await git(root, ['diff', '--unified=0', '--no-color', sinceSha, 'HEAD', '--', `docs/specs/${planSetId}`, `docs/implementation/${planSetId}`]);
    if (!out.trim()) return '';
    const files = parseDiff(out);
    if (!files.length) return '';
    const header = `Upstream documents changed since your previous completion (commit ${sinceSha.slice(0, 7)}). Sections and ids not listed here are unchanged.`;
    if (files.length > MAX_FILES) return `${header}\n${files.map((item) => item.path).join('\n')}\n(many files changed: re-read the documents)`.slice(0, MAX_BYTES);
    const rows = [];
    for (const file of files) {
      const content = await git(root, ['show', `HEAD:${file.path}`]).catch(() => '');
      const sections = sectionsFor(content, file.hunks);
      rows.push(`${file.path}: sections [${capped(sections, MAX_SECTIONS)}]; ids [${capped([...file.ids], MAX_IDS)}]`);
    }
    const rule = 'Update only what these changes require. Leave everything that does not cite a listed section or id exactly as it is; do not rewrite it.';
    return `${header}\n${rows.join('\n')}\n\n${rule}`.slice(0, MAX_BYTES);
  } catch {
    return '';
  }
}
