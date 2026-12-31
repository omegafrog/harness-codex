// What the roles read besides the request: the terms, the boundaries and the requirement documents of the base branch, and the attached
// material. Design, plans, reports and code stay out: they belong to later stages. The copies come from the base branch, never from the
// workspace, where a document of this workflow may already hold what the discussion is about to decide.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const git = (root, args) => run('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout, () => null);
export const TERMS = Object.freeze(['CONTEXT.md', 'CONTEXT-MAP.md']);
const REQUIREMENTS = /^docs\/specs\/[^/]+\/(?:product-spec|requirements)\.md$/;
const RULE_ID = /\b[A-Z]{2,}(?:-[A-Z]+)*-\d+\b/g;

export async function baseBranch(root) {
  const remote = (await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']))?.trim();
  for (const name of ['main', remote, 'origin/main', 'master']) if (name && await git(root, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])) return name;
  return null;
}

const show = (root, branch, path) => git(root, ['show', `${branch}:${path}`]);

// The documents a facilitator may choose from, with enough of each to see what it is about.
export async function listBaseline(root) {
  const branch = await baseBranch(root);
  if (!branch) return { branch: null, always: [], specs: [] };
  const paths = (await git(root, ['ls-tree', '-r', '-z', '--name-only', branch, '--', ...TERMS, 'docs/specs']) ?? '').split('\0');
  const specs = await Promise.all(paths.filter((path) => REQUIREMENTS.test(path)).map(async (path) => {
    const text = await show(root, branch, path) ?? '';
    const about = text.split('\n').find((line) => line.trim() && !/^\s*(?:#|>|\||---|[-*]\s)/.test(line)) ?? '';
    return { path, title: /^#\s+(.+)$/m.exec(text)?.[1] ?? path, about: about.trim().slice(0, 160) };
  }));
  return { branch, always: TERMS.filter((path) => paths.includes(path)), specs };
}

// Copies the chosen documents next to the ledger and returns what the roles read.
export async function writeBaseline({ root, directory, specs, attachments = [] }) {
  if (!Array.isArray(specs)) throw new Error('specs is required: the base-branch requirement documents of the features this request changes (the `sources` command lists them), or []');
  const found = await listBaseline(root);
  const unknown = specs.filter((path) => !found.specs.some((item) => item.path === path));
  if (unknown.length) throw new Error(`not a requirement document of the base branch: ${unknown.join(', ')}. Choose from: ${found.specs.map((item) => item.path).join(', ') || 'none'}`);
  const materials = [];
  for (const path of attachments) {
    const file = isAbsolute(path) ? path : resolve(root, path);
    materials.push({ path, file, text: await readFile(file, 'utf8').catch(() => { throw new Error(`the attached material cannot be read: ${path}`); }) });
  }
  const target = join(directory, 'baseline');
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const documents = [];
  const rules = new Set();
  for (const path of [...found.always, ...specs]) {
    const text = await show(root, found.branch, path) ?? '';
    const file = join(target, path.replace(/\//g, '__'));
    await writeFile(file, text);
    if (specs.includes(path)) for (const id of text.match(RULE_ID) ?? []) rules.add(id);
    documents.push({ path, file });
  }
  return { sources: { branch: found.branch, documents, attachments: materials.map(({ path, file, text }) => ({ path, file, sha: createHash('sha256').update(text).digest('hex').slice(0, 16) })), rules: [...rules] }, materials };
}

// The numbered sentences of the documents (goals, rules, exceptions), each with its id: what an interview compares the user's words with.
export async function numberedLines(documents) {
  return Promise.all(documents.map(async ({ path, file }) => ({ path, file, lines: (await readFile(file, 'utf8')).split(/\r?\n/).map((line) => line.trim()).filter((line) => /(?:^|[^A-Za-z])[A-Z]+(?:-[A-Z]+)*-\d+/.test(line)) })));
}

// A document marked `part: rules` is given as a file of its numbered sentences; one without any is left out.
export async function rulesOfRead(read) {
  const parts = await numberedLines(read.filter((item) => item.part === 'rules'));
  const found = new Map();
  for (const { path, file, lines } of parts) if (lines.length) { await writeFile(`${file}.rules.md`, `${lines.join('\n')}\n`); found.set(path, `${file}.rules.md`); }
  return read.filter((item) => item.part !== 'rules' || found.has(item.path)).map((item) => (item.part === 'rules' ? { ...item, file: found.get(item.path) } : item));
}

// The chapters of an attached text: its shallowest heading level that occurs more than once.
export function chaptersOf(text) {
  let fenced = false;
  const heads = String(text).split(/\r?\n/).flatMap((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return []; }
    const found = !fenced && /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    return found ? [{ level: found[1].length, title: found[2], line: index + 1 }] : [];
  });
  const level = [1, 2, 3, 4, 5, 6].find((depth) => heads.filter((head) => head.level === depth).length > 1);
  const chapters = heads.filter((head) => head.level === level);
  return chapters.map(({ title, line }, index) => ({ title, line, end: chapters[index + 1]?.line ?? Infinity }));
}

// Chapters no feature and no left-out topic points into. A source points with `<path>:<line>`; one source may name several.
export function uncoveredChapters(materials, entries) {
  const sources = entries.map((entry) => String(entry?.source ?? ''));
  return materials.flatMap(({ path, text }) => {
    const lines = sources.flatMap((source) => source.split(path).slice(1).flatMap((rest) => { const at = /^[`"')\]]*:(\d+)/.exec(rest); return at ? [Number(at[1])] : []; }));
    return chaptersOf(text).filter((chapter) => !lines.some((line) => line >= chapter.line && line < chapter.end)).map(({ title, line }) => `${path}:${line} ${title}`);
  });
}
