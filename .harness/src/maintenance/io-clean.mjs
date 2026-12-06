import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

const DAY_MS = 86_400_000;

function topEntryOf(ioRoot, path) {
  const rel = relative(ioRoot, resolve(path));
  if (!rel || rel.startsWith('..') || resolve(rel) === rel) return null;
  return rel.split(sep)[0];
}

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectStrings(item, out));
}

export function worktreePaths(root) {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9));
  } catch { return []; }
}

// Top-level .io entries that must survive: runtime, registered worktrees, worktree.json references.
export function protectedEntries(root, ioRoot) {
  const keep = new Set(['runtime']);
  const refs = [...worktreePaths(root)];
  try {
    const strings = [];
    collectStrings(JSON.parse(readFileSync(join(ioRoot, 'worktree.json'), 'utf8')), strings);
    refs.push(...strings.filter((s) => s.startsWith('/')));
  } catch { /* no live worktree.json */ }
  for (const ref of refs) {
    const top = topEntryOf(ioRoot, ref);
    if (top) keep.add(top);
  }
  // A worktree path may also be listed with symlinks resolved.
  for (const ref of worktreePaths(root)) {
    try { const top = topEntryOf(realpathSync(ioRoot), realpathSync(ref)); if (top) keep.add(top); } catch { /* gone */ }
  }
  return keep;
}

// Sizes without following symlinks (symlink counts as its own link size).
export function sizeOf(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of readdirSync(path)) total += sizeOf(join(path, name));
  return total;
}

export function planIoClean({ root, olderThanDays = 7, now = Date.now() }) {
  const ioRoot = resolve(root, '.io');
  const keep = protectedEntries(root, ioRoot);
  const cutoff = now - olderThanDays * DAY_MS;
  const candidates = [];
  const skipped = [];
  let names = [];
  try { names = readdirSync(ioRoot); } catch { return { ioRoot, candidates, skipped, total_bytes: 0 }; }
  for (const name of names.sort()) {
    const path = join(ioRoot, name);
    const stat = lstatSync(path);
    if (keep.has(name)) { skipped.push({ name, reason: 'protected' }); continue; }
    if (stat.isSymbolicLink()) {
      let escapes = true;
      try { escapes = topEntryOf(realpathSync(ioRoot), realpathSync(path)) === null; } catch { escapes = true; }
      if (escapes) { skipped.push({ name, reason: 'symlink-escapes-io' }); continue; }
    }
    if (stat.mtimeMs > cutoff) { skipped.push({ name, reason: 'recent' }); continue; }
    candidates.push({ name, path, bytes: sizeOf(path) });
  }
  return { ioRoot, candidates, skipped, total_bytes: candidates.reduce((sum, c) => sum + c.bytes, 0) };
}

export function applyIoClean(plan) {
  const removed = [];
  for (const candidate of plan.candidates) {
    if (resolve(candidate.path, '..') !== plan.ioRoot || basename(candidate.path) === 'runtime') continue;
    rmSync(candidate.path, { recursive: true, force: true }); // rm unlinks symlinks without following them
    removed.push(candidate.name);
  }
  return removed;
}

export function runIoClean(argv, { root = process.cwd(), now = Date.now(), write = (text) => process.stdout.write(text) } = {}) {
  let apply = false;
  let days = 7;
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--apply') apply = true;
    else if (arg === '--older-than-days') { days = Number(args.shift()); if (!Number.isFinite(days) || days < 0) throw new Error('--older-than-days needs a non-negative number'); }
    else if (arg === '--project') root = resolve(args.shift());
    else throw new Error(`Unknown option: ${arg}\nUsage: harness-io-clean [--project <path>] [--older-than-days N] [--apply]`);
  }
  const plan = planIoClean({ root, olderThanDays: days, now });
  const mb = (plan.total_bytes / 1048576).toFixed(1);
  write(`${apply ? 'APPLY' : 'DRY RUN'}: ${plan.candidates.length} candidate(s) older than ${days} day(s), ${mb} MB (skipped ${plan.skipped.length})\n`);
  if (!apply) { for (const c of plan.candidates) write(`  ${c.name}\n`); write('Re-run with --apply to delete.\n'); return plan; }
  const removed = applyIoClean(plan);
  write(`Removed ${removed.length} entr${removed.length === 1 ? 'y' : 'ies'}.\n`);
  return plan;
}
