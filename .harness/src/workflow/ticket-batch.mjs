// Parallel tactical-code: one execution, one detached git worktree per ticket under .io/ticket-worktrees/<execution>/<plan>.
// The runner creates and removes them (a sandboxed worker cannot write .git); the worker only copies their changes back.
import { missingNameSettled, missingTicketMethods } from './ticket-names.mjs';
import { earlierDrafts } from './earlier-drafts.mjs';
import { reportLine } from './ticket-stop-check.mjs';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

export const TICKET_BATCH_LIMIT = 3;
export const TICKET_WORKTREE_DIRECTORY = '.io/ticket-worktrees';
const git = (cwd, args, encoding = 'utf8') => execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

// Integration receipts outlive the execution directory: a resumed execution finds its tickets already integrated.
// Keyed by plan set, so an older plan set with the same ticket ID cannot satisfy or block the gate.
export const TICKET_RECEIPT_DIRECTORY = '.io/ticket-receipts';
const PLAN_SET_FILE = '.plan-set';
const receiptPath = (root, planSetId, planId) => join(root, TICKET_RECEIPT_DIRECTORY, planSetId || '_', `${planId}.json`);
export const receiptPaths = (root, planSetId, planId) => {
  try { return JSON.parse(readFileSync(receiptPath(root, planSetId, planId), 'utf8')).paths; } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
export function removeTicketReceipts(root, planSetId, planIds) {
  for (const planId of planIds) rmSync(receiptPath(root, planSetId, planId), { force: true });
}

export const completedPlanIds = (input, result) => input?.context?.plan_ids
  ? (result?.completed_plan_ids || []).filter((id) => input.context.plan_ids.includes(id))
  : [input?.context?.plan_id].filter(Boolean);

const dirtyWorktree = (path) => existsSync(path) && git(path, ['status', '--porcelain', '--untracked-files=all']).split('\n').some((line) => line && !/^.. "?\.(git|io)(\/|"|$)/.test(line));
// Snapshot a dirty ticket worktree into refs/harness/ticket-recovery/<execution>/<plan>; returns false when the snapshot failed.
function snapshotTicketWorktree(root, path, ref) {
  if (!existsSync(path)) return true;
  try {
    if (!dirtyWorktree(path)) return true;
    const dir = mkdtempSync(join(tmpdir(), 'ticket-snapshot-'));
    try {
      const run = (args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: path, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      run(['read-tree', 'HEAD']);
      run(['add', '-A', '--', '.', ':(exclude).io', ':(exclude).git']);
      const tree = run(['write-tree']);
      const commit = run(['-c', 'user.name=harness', '-c', 'user.email=harness@localhost', 'commit-tree', tree, '-p', 'HEAD', '-m', `Recovery snapshot of ticket worktree ${ref}`]);
      git(root, ['update-ref', ref, commit]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    return true;
  } catch (e) { return false; }
}

// Only worktrees registered below this feature's own directory are removed; other worktree records are left alone.
// A worktree with uncommitted work is snapshotted to refs/harness/ticket-recovery first and kept on disk if that fails.
// keepDirty: an ended execution leaves a worktree with uncommitted work in place (after the snapshot) so its retry adopts it.
export function removeTicketWorktrees(root, executionId = null, { keepDirty = false } = {}) {
  const relativePath = join(TICKET_WORKTREE_DIRECTORY, executionId || '');
  if (!existsSync(join(root, TICKET_WORKTREE_DIRECTORY))) return;
  const base = `${join(realpathSync(root), TICKET_WORKTREE_DIRECTORY)}/`;
  const prefix = `${join(realpathSync(root), relativePath)}/`;
  let kept = false;
  for (const line of git(root, ['worktree', 'list', '--porcelain']).split('\n')) {
    if (!line.startsWith(`worktree ${prefix}`)) continue;
    const path = line.slice('worktree '.length);
    if (!snapshotTicketWorktree(root, path, `refs/harness/ticket-recovery/${path.slice(base.length)}`) || (keepDirty && dirtyWorktree(path))) { kept = true; continue; }
    git(root, ['worktree', 'remove', '--force', path]);
  }
  if (!kept) rmSync(join(root, relativePath), { recursive: true, force: true });
}

// The completed tickets whose integrated changes the commit request does not fully carry.
export function uncommittedBatchPlans(root, planSetId, planIds, requested = []) {
  let subjects;
  const committedEarlier = (planId) => {
    subjects ??= git(root, ['log', '--format=%s', '--fixed-strings', `--grep=tactical-code: ${planSetId}/`]).split('\n').filter((subject) => subject.startsWith(`tactical-code: ${planSetId}/`));
    return subjects.some((subject) => subject.split(/[/,\s]+/).includes(planId));
  };
  return planIds.filter((planId) => {
    const paths = receiptPaths(root, planSetId, planId);
    if (!paths) return true;
    if (!paths.length) return !committedEarlier(planId);
    const changed = paths.filter((path) => git(root, ['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=all', '--', path]));
    return !changed.length || changed.some((path) => !requested.some((item) => path === item || path.startsWith(`${item.replace(/\/$/, '')}/`)));
  });
}

// Tickets an earlier attempt already integrated into the workspace without committing: plan id -> its still-changed paths.
export function integratedUncommittedPlans(root, planSetId, planIds) {
  const found = {};
  for (const planId of planIds) {
    const paths = receiptPaths(root, planSetId, planId);
    if (!paths?.length) continue;
    const changed = paths.filter((path) => git(root, ['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=all', '--', path]));
    if (changed.length) found[planId] = changed;
  }
  return found;
}

// A batch ticket's changes that an earlier attempt integrated into the workspace without committing move back into its
// fresh ticket worktree, so its sub-agent completes them there like any other ticket instead of the batch worker owning
// half-done code in the shared workspace. A path another batch ticket's receipt also names stays put. Each moved file is
// copied to backupDirectory first. Returns plan id -> moved paths.
export function moveIntegratedIntoWorktrees(root, planSetId, worktrees, backupDirectory) {
  const ids = Object.keys(worktrees);
  const integrated = integratedUncommittedPlans(root, planSetId, ids);
  const moved = {};
  for (const [planId, paths] of Object.entries(integrated)) {
    const worktree = worktrees[planId];
    if (!existsSync(join(worktree || '', '.git'))) continue;
    const shared = new Set(ids.filter((id) => id !== planId).flatMap((id) => receiptPaths(root, planSetId, id) || []));
    const mine = paths.filter((path) => !shared.has(path) && insideWorkspace(root, path));
    if (!mine.length || mine.length !== paths.length) continue;
    const tracked = new Set(git(root, ['ls-files', '-z', '--', ...mine]).split('\0').filter(Boolean));
    const states = mine.map((path) => fileState(join(root, path)));
    if (states.some((state) => state?.content === null)) continue;
    for (const [index, path] of mine.entries()) {
      const state = states[index];
      if (state) {
        for (const base of [backupDirectory ? join(backupDirectory, planId) : null, worktree].filter(Boolean)) {
          mkdirSync(dirname(join(base, path)), { recursive: true });
          writeFileSync(join(base, path), state.content);
          chmodSync(join(base, path), state.mode);
        }
      } else rmSync(join(worktree, path), { force: true });
    }
    for (const path of mine) {
      if (tracked.has(path)) git(root, ['checkout', 'HEAD', '--', path]);
      else rmSync(join(root, path), { force: true });
    }
    removeTicketReceipts(root, planSetId, [planId]);
    moved[planId] = mine;
  }
  return moved;
}

export function ticketWorktreePaths(root, executionId, planIds) {
  return Object.fromEntries(planIds.map((planId) => [planId, join(root, TICKET_WORKTREE_DIRECTORY, executionId, planId)]));
}

function adoptTicketWorktrees(root, other, executionId, planIds, planSetId) {
  const oldDirectory = join(root, TICKET_WORKTREE_DIRECTORY, other);
  let previous = '';
  try { previous = readFileSync(join(oldDirectory, PLAN_SET_FILE), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous !== (planSetId || '')) return;
  git(root, ['worktree', 'prune']);
  for (const planId of planIds) {
    const from = join(oldDirectory, planId);
    const to = join(root, TICKET_WORKTREE_DIRECTORY, executionId, planId);
    if (!existsSync(join(from, '.git')) || existsSync(join(to, '.git'))) continue;
    try {
      mkdirSync(dirname(to), { recursive: true });
      git(root, ['worktree', 'move', from, to]);
    } catch { /* left in place: removal snapshots it */ }
  }
}

// Called only for the execution that is now running: a workflow worktree runs one tactical-code execution at a time,
// so every other batch directory is stale. Existing worktrees of this execution are kept with their work;
// a stale worktree of the same plan set and a requested plan is moved in with its uncommitted work, the rest is snapshotted before removal.
const MOVE_CONFLICTS_FILE = '.move-conflicts.json';
export function ticketMoveConflicts(root, executionId) {
  try { return JSON.parse(readFileSync(join(root, TICKET_WORKTREE_DIRECTORY, executionId, MOVE_CONFLICTS_FILE), 'utf8')); } catch { return {}; }
}
const MOVED_FILE = '.moved.json';
// What a coordinator needs to know about each ticket worktree without opening it: HEAD, whether it was moved to the workspace HEAD, uncommitted file names, and the ticket document change stat.
export function ticketWorktreeStatus(root, executionId, paths, refresh = {}) {
  let moved = {};
  try { moved = JSON.parse(readFileSync(join(root, TICKET_WORKTREE_DIRECTORY, executionId, MOVED_FILE), 'utf8')); } catch { /* none */ }
  const status = {};
  for (const [id, path] of Object.entries(paths)) {
    try {
      const files = git(path, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((line) => line && !/^.. "?\.(git|io)(\/|"|$)/.test(line)).map((line) => line.slice(3));
      const entry = { path, head: git(path, ['rev-parse', 'HEAD']).trim(), moved_to_workspace_head: Boolean(moved[id]), uncommitted_files: files.slice(0, 30) };
      if (moved[id]) entry.moved_from = moved[id].from;
      if (files.length > 30) entry.uncommitted_files_omitted = files.length - 30;
      if (refresh[id]) { try { entry.ticket_refresh_diff_stat = git(path, ['diff', '--stat', refresh[id].since_commit, 'HEAD', '--', refresh[id].ticket_path]).trim().split('\n').slice(0, 5).join('\n'); } catch { /* unknown commit */ } }
      status[id] = entry;
    } catch { /* worktree unreadable */ }
  }
  return status;
}
// Bring a reused ticket worktree to the workspace HEAD keeping its uncommitted work; returns null when moved or left alone, else the conflicting files.
function moveTicketWorktreeToHead(root, path, planKey, executionId) {
  try {
    const head = git(root, ['rev-parse', 'HEAD']).trim();
    const old = git(path, ['rev-parse', 'HEAD']).trim();
    if (head === old) return null;
    const dirty = dirtyWorktree(path);
    const ancestor = (() => { try { git(root, ['merge-base', '--is-ancestor', old, head]); return true; } catch { return false; } })();
    if (!dirty) { if (ancestor) git(path, ['checkout', '--detach', head]); return null; }
    const dir = mkdtempSync(join(tmpdir(), 'ticket-move-'));
    let snapshot;
    try {
      const run = (args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: path, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      run(['read-tree', 'HEAD']);
      run(['add', '-A', '--', '.', ':(exclude).io', ':(exclude).git']);
      snapshot = run(['-c', 'user.name=harness', '-c', 'user.email=harness@localhost', 'commit-tree', run(['write-tree']), '-p', 'HEAD', '-m', 'Ticket worktree move snapshot']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    git(root, ['update-ref', `refs/harness/ticket-recovery/${executionId}/${planKey}-move`, snapshot]);
    const files = git(path, ['diff', '--name-only', old, snapshot]).split('\n').filter(Boolean);
    const restore = () => {
      try { git(path, ['reset', '--hard', '-q']); git(path, ['clean', '-fdq', '-e', '.io']); git(path, ['checkout', '--detach', '--force', snapshot]); git(path, ['reset', '-q', '--mixed', old]); } catch { /* snapshot ref keeps the work */ }
    };
    try {
      git(path, ['checkout', '--detach', '--force', head]);
      git(path, ['clean', '-fdq', '-e', '.io']);
      const patch = git(path, ['diff', '--binary', old, snapshot], 'buffer');
      execFileSync('git', ['apply', '--3way'], { cwd: path, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
      git(path, ['reset', '-q']);
      return null;
    } catch {
      let conflicts = [];
      try { conflicts = git(path, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean); } catch { /* none */ }
      restore();
      return { base: old, head, files: conflicts.length ? conflicts : files };
    }
  } catch { return null; }
}

export function ensureTicketWorktrees(root, executionId, planIds, planSetId = null) {
  const directory = join(root, TICKET_WORKTREE_DIRECTORY);
  if (existsSync(directory)) {
    for (const other of readdirSync(directory)) {
      if (other === executionId) continue;
      adoptTicketWorktrees(root, other, executionId, planIds, planSetId);
      removeTicketWorktrees(root, other);
    }
  }
  mkdirSync(join(directory, executionId), { recursive: true });
  writeFileSync(join(directory, executionId, PLAN_SET_FILE), planSetId || '');
  const paths = ticketWorktreePaths(root, executionId, planIds);
  const conflicts = {};
  const moves = {};
  for (const path of Object.values(paths)) {
    if (existsSync(join(path, '.git'))) {
      const planKey = basename(path);
      let before = null;
      try { before = git(path, ['rev-parse', 'HEAD']).trim(); } catch { /* unreadable */ }
      const conflict = moveTicketWorktreeToHead(root, path, planKey, executionId);
      if (conflict) conflicts[planKey] = conflict;
      else if (before) {
        try { const after = git(path, ['rev-parse', 'HEAD']).trim(); if (after !== before) moves[planKey] = { from: before, to: after }; } catch { /* unreadable */ }
      }
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    git(root, ['worktree', 'prune']);
    git(root, ['worktree', 'add', '--detach', path, 'HEAD']);
  }
  if (Object.keys(moves).length) writeFileSync(join(directory, executionId, MOVED_FILE), JSON.stringify(moves));
  else rmSync(join(directory, executionId, MOVED_FILE), { force: true });
  const conflictFile = join(directory, executionId, MOVE_CONFLICTS_FILE);
  if (Object.keys(conflicts).length) writeFileSync(conflictFile, JSON.stringify(conflicts));
  else rmSync(conflictFile, { force: true });
  return paths;
}

const fileState = (path) => {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
  return stat.isFile() ? { content: readFileSync(path), mode: stat.mode & 0o777 } : { content: null };
};
// A symlinked directory in the main workspace must not redirect a write outside it.
const insideWorkspace = (root, path) => {
  let parent = dirname(join(root, path));
  while (!existsSync(parent)) parent = dirname(parent);
  const inside = relative(realpathSync(root), realpathSync(parent));
  return inside !== '..' && !inside.startsWith('../');
};
const executable = (state) => Boolean(state?.mode & 0o100);
const same = (a, b) => (a === null || b === null ? a === b : a.content !== null && b.content !== null && a.content.equals(b.content));

export function mergeText(ours, base, theirs) {
  const directory = mkdtempSync(join(tmpdir(), 'harness-merge-'));
  try {
    const paths = [ours, base, theirs].map((content, index) => { const path = join(directory, String(index)); writeFileSync(path, content); return path; });
    return git(directory, ['merge-file', '-p', ...paths], 'buffer');
  } catch { return null; } finally { rmSync(directory, { recursive: true, force: true }); }
}

// Applies the worktree's changes against its HEAD onto the main workspace. All files are decided first: one conflict
// means nothing is written, so uncommitted changes already in the main workspace are never overwritten.
// The worktree is removed on success, so an unfinished ticket is refused first: its implementer can still work there, and
// the runner keeps it for the next run. names: missing method -> its name in the code, or the ticket that owns it; both are checked.
// Conflicting files that were clean when the execution started, so their change in the shared workspace was made during it.
// {} when the start was not recorded.
function changedDuringRun(root, executionId, conflicts) {
  let files;
  try { files = JSON.parse(readFileSync(join(root, '.io/runtime/executions', executionId, 'document-baseline.json'), 'utf8')).files; } catch { return {}; }
  if (!files || typeof files !== 'object') return {};
  const during = conflicts.filter((path) => !Object.hasOwn(files, path));
  return during.length ? { changed_during_this_run: during, note: 'These files had no uncommitted change when this execution started. Another ticket of this batch was integrated into them, a helper of this execution wrote to the shared workspace by mistake, or the user edited them. Follow the conflict rule of the GUIDE; do not ask the orchestrator.' } : {};
}

// The ticket's implementer's last report line (JSON fields only): items it still lists as remaining and its prerequisite gaps.
function reportedUnfinished(root, executionId, ticket) {
  let text;
  try { text = readFileSync(join(root, '.io/runtime/executions', executionId, 'subagents.jsonl'), 'utf8'); } catch { return null; }
  let last = null;
  for (const row of text.split('\n')) {
    let record;
    try { record = JSON.parse(row); } catch { continue; }
    const report = record?.event === 'SubagentStop' ? reportLine(record.result) : null;
    if (report?.ticket === ticket) last = report;
  }
  if (!last) return null;
  const remaining = (Array.isArray(last.ticket_progress) ? last.ticket_progress : []).filter((entry) => entry?.state === 'remaining').map((entry) => entry.item);
  const gaps = Array.isArray(last.prerequisite_gaps) ? last.prerequisite_gaps : [];
  return remaining.length || gaps.length ? { remaining, prerequisite_gaps: gaps } : null;
}

export function integrateTicketWorktree(root, worktree, { names = {} } = {}) {
  const source = resolve(root, worktree);
  if (!/^[^./][^/]*\/[^./][^/]*$/.test(relative(join(resolve(root), TICKET_WORKTREE_DIRECTORY), source))) throw new Error(`Not a ticket worktree: ${worktree}`);
  if (!existsSync(join(source, '.git'))) throw new Error(`Ticket worktree is missing: ${worktree}`);
  const setFile = join(dirname(source), PLAN_SET_FILE);
  const planSet = existsSync(setFile) ? readFileSync(setFile, 'utf8') : '';
  const ticketPath = planSet ? join(root, 'docs/plans', planSet, `${basename(source)}.md`) : null;
  const missing = ticketPath && existsSync(ticketPath) ? missingTicketMethods(source, readFileSync(ticketPath, 'utf8'))
    .filter((name) => !missingNameSettled({ root: source, planSetId: planSet, planId: basename(source), name, words: Object.hasOwn(names, name) ? [names[name]] : [] })) : [];
  if (missing.length) return { status: 'unfinished', missing_names: missing, next: 'Nothing was integrated and the worktree is kept. The ticket names these methods and no source file holds them: have them implemented in this worktree, then integrate again. For one that exists under another name add --name <method>=<name in the code>; for one that another ticket of the plan set implements add --name <method>=<that ticket ID>. Both are checked. A ticket that cannot be finished in this run is not integrated: leave its worktree as it is, and the next run continues there.' };
  const reported = reportedUnfinished(root, basename(dirname(source)), basename(source));
  if (reported) return { status: 'unfinished', remaining: reported.remaining, prerequisite_gaps: reported.prerequisite_gaps, next: 'Nothing was integrated and the worktree is kept. Its implementer last reported these items remaining / these prerequisite gaps. Send the work back to that same implementer with followup_task to finish it here, or, for a gap that receive accepts, return the stage blocked without integrating; the next run continues in this worktree.' };
  const list = (args) => git(source, args).split('\0').filter(Boolean);
  const changed = [...new Set([...list(['diff', '--name-only', '--no-renames', '-z', 'HEAD']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])])]
    .filter((path) => !/^(?:\.git|\.io)(?:\/|$)/.test(path)).sort();
  const tracked = new Map(list(['ls-tree', '-r', '-z', 'HEAD']).map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)]));
  const writes = [], conflicts = [], drafts = [];
  const draftOf = earlierDrafts({ root, planSetId: planSet, ticketId: basename(source), executionId: basename(dirname(source)) });
  for (const path of changed) {
    const base = tracked.has(path) ? { content: git(source, ['cat-file', '--filters', `HEAD:${path}`], 'buffer') } : null;
    const ours = fileState(join(root, path)), theirs = fileState(join(source, path));
    const modeChanged = Boolean(base && theirs) && executable(theirs) !== (tracked.get(path) === '100755');
    if (same(ours, theirs) && !(modeChanged && executable(ours) !== executable(theirs))) continue;
    if (!insideWorkspace(root, path) || (theirs && theirs.content === null)) conflicts.push(path);
    // The ticket's own abandoned draft: the finished ticket replaces it, and a copy is kept.
    else if (ours?.content && !same(ours, base) && draftOf(path)) {
      drafts.push({ path, written_in: draftOf(path), content: ours.content });
      writes.push({ path, content: theirs?.content ?? null, mode: theirs?.mode });
    } else if (same(ours, base)) writes.push({ path, content: theirs?.content ?? null, mode: base && !modeChanged ? ours.mode : theirs?.mode });
    else {
      const merged = base && ours?.content && theirs ? mergeText(ours.content, base.content, theirs.content) : null;
      if (merged) writes.push({ path, content: merged, mode: modeChanged ? theirs.mode : ours.mode });
      else conflicts.push(path);
    }
  }
  if (conflicts.length) return { status: 'conflict', conflicts, ...changedDuringRun(root, basename(dirname(source)), conflicts) };
  const draftDirectory = join('.io/ticket-drafts', basename(dirname(source)), basename(source));
  for (const { path, content } of drafts) {
    const copy = join(root, draftDirectory, path);
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, content, { mode: 0o600 });
  }
  for (const { path, content, mode } of writes) {
    const target = join(root, path);
    if (content === null) { rmSync(target, { force: true }); continue; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    chmodSync(target, mode);
  }
  // The finish gate reads this to check that every completed ticket's changes are in the commit request.
  const planSetId = readFileSync(join(dirname(source), PLAN_SET_FILE), 'utf8');
  const receipt = receiptPath(root, planSetId, basename(source));
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, JSON.stringify({ paths: [...new Set([...(receiptPaths(root, planSetId, basename(source)) || []), ...changed])].sort() }));
  // Removed so test runners in the main workspace do not pick up the copy; the runner removes the git record.
  rmSync(source, { recursive: true, force: true });
  return { status: 'integrated', paths: changed, ...(drafts.length ? { replaced_drafts: drafts.map(({ path, written_in }) => ({ path, written_in, copy: join(draftDirectory, path) })) } : {}) };
}
