// Sets a downstream ticket's uncommitted changes aside so an upstream ticket can verify, and gives them back when that
// downstream ticket runs. Nothing is deleted before a git ref holds the snapshot.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { mergeText } from './ticket-batch.mjs';

const git = (cwd, args, { env, input, buffer } = {}) => execFileSync('git', ['--no-optional-locks', ...args], { cwd, env: env ? { ...process.env, ...env } : process.env, input, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
const tryGit = (...args) => { try { return git(...args); } catch { return null; } };
const refOf = (planSetId, owner) => `refs/harness/parked/${planSetId}/${owner}`;
const recordPath = (root, planSetId, owner) => join(root, '.io/parked-changes', planSetId, `${owner}.json`);
const readRecord = (root, planSetId, owner) => { try { return JSON.parse(readFileSync(recordPath(root, planSetId, owner), 'utf8')); } catch { return null; } };
const PROTECTED = /^(?:\.git|\.io|\.harness)(?:\/|$)/;

export function normalizeParkPath(root, path) {
  if (typeof path !== 'string' || !path.trim()) return null;
  const rel = relative(resolve(root), resolve(root, path));
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || PROTECTED.test(rel)) return null;
  return rel;
}

// Paths that differ from HEAD: tracked changes and untracked files.
export function dirtyPaths(root) {
  const list = (args) => git(root, args).split('\0').filter(Boolean);
  return new Set([...list(['diff', '--name-only', '--no-renames', '-z', 'HEAD']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])]);
}

export function parkForeignChanges({ root, planSetId, ownerTicket, fromTicket, paths }) {
  const wanted = [...new Set((paths || []).map((path) => normalizeParkPath(root, path)))];
  if (!planSetId || !ownerTicket || !wanted.length || wanted.includes(null)) throw new Error('parkForeignChanges: plan set, owner ticket and workspace-relative paths are required');
  const dirty = dirtyPaths(root);
  const clean = wanted.find((path) => !dirty.has(path));
  if (clean) throw new Error(`parkForeignChanges: ${clean} has no uncommitted change`);
  const ref = refOf(planSetId, ownerTicket);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const previous = readRecord(root, planSetId, ownerTicket);
  const existing = tryGit(root, ['rev-parse', '--verify', '-q', ref])?.trim() || null;
  const scratch = mkdtempSync(join(tmpdir(), 'harness-park-'));
  let commit;
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    git(root, ['read-tree', existing || head], { env });
    git(root, ['add', '-A', '--', ...wanted], { env });
    const tree = git(root, ['write-tree'], { env }).trim();
    commit = git(root, ['-c', 'user.name=harness', '-c', 'user.email=harness@localhost', 'commit-tree', tree, '-p', head, '-m', `parked changes of ${ownerTicket} (from ${fromTicket || 'unknown'})`]).trim();
    git(root, ['update-ref', ref, commit]);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const record = { ref, base_commit: previous?.base_commit || head, paths: [...new Set([...(previous?.paths || []), ...wanted])].sort(), parked_at: new Date().toISOString(), from_ticket: fromTicket || null };
  mkdirSync(dirname(recordPath(root, planSetId, ownerTicket)), { recursive: true });
  writeFileSync(recordPath(root, planSetId, ownerTicket), JSON.stringify(record, null, 2));
  // The snapshot and record exist; only now set the workspace back to HEAD.
  const inHead = new Set(git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...wanted]).split('\0').filter(Boolean));
  const tracked = wanted.filter((path) => inHead.has(path));
  if (tracked.length) git(root, ['checkout', 'HEAD', '--', ...tracked]);
  for (const path of wanted) if (!inHead.has(path)) rmSync(join(root, path), { force: true });
  return record;
}

const show = (root, rev, path) => tryGit(root, ['cat-file', '--filters', `${rev}:${path}`], { buffer: true });
const readOurs = (root, path) => { try { return readFileSync(join(root, path)); } catch { return null; } };
const sameBuf = (a, b) => (a === null || b === null ? a === b : a.equals(b));

// Merges the parked files back into `target` (default: the main workspace). Conflicting paths stay in the ref/record.
export function restoreParkedChanges({ root, planSetId, ownerTicket, target = root }) {
  const record = readRecord(root, planSetId, ownerTicket);
  if (!record) return null;
  const restored = [], conflicts = [];
  const writes = [];
  for (const path of record.paths) {
    if (!normalizeParkPath(target, path)) { conflicts.push(path); continue; }
    const base = show(root, record.base_commit, path), theirs = show(root, record.ref, path), ours = readOurs(target, path);
    if (sameBuf(ours, theirs)) { restored.push(path); continue; }
    let content;
    if (sameBuf(ours, base)) content = theirs;
    else if (sameBuf(theirs, base)) { restored.push(path); continue; }
    else content = base && ours && theirs ? mergeText(ours, base, theirs) : null;
    if (content === null && !(sameBuf(ours, base) && theirs === null)) { conflicts.push(path); continue; }
    writes.push({ path, content });
    restored.push(path);
  }
  for (const { path, content } of writes) {
    if (content === null) { rmSync(join(target, path), { force: true }); continue; }
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  if (conflicts.length) writeFileSync(recordPath(root, planSetId, ownerTicket), JSON.stringify({ ...record, paths: conflicts }, null, 2));
  else { rmSync(recordPath(root, planSetId, ownerTicket), { force: true }); tryGit(root, ['update-ref', '-d', record.ref]); }
  return { ref: record.ref, paths: restored, conflicts };
}

export const hasParkedChanges = (root, planSetId, ownerTicket) => existsSync(recordPath(root, planSetId, ownerTicket));
