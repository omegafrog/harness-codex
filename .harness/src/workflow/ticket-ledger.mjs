// ADR-017 D2: per-ticket progress ledger (runner-only writes) and checkpoint commits kept outside every branch.
// Ledger: <root>/.io/runtime/tickets/<planSetId>/<ticketId>.json. Checkpoint: refs/harness/checkpoints/<planSetId>/<ticketId>
// (a commit object of HEAD + the ticket's unfinished changes, built with a temporary index; the shared repo lets linked worktrees see it).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { receiptPaths, uncommittedBatchPlans } from './ticket-batch.mjs';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const safe = (value, label) => { if (typeof value !== 'string' || !SAFE_ID.test(value) || value.includes('..')) throw new Error(`Unsafe ${label}: ${value}`); return value; };
const git = (cwd, args, { env = {}, input } = {}) => execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, input, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
const ledgerPath = (root, planSetId, ticketId) => join(root, '.io/runtime/tickets', safe(planSetId, 'plan set id'), `${safe(ticketId, 'ticket id')}.json`);
export const checkpointRef = (planSetId, ticketId) => `refs/harness/checkpoints/${safe(planSetId, 'plan set id')}/${safe(ticketId, 'ticket id')}`;

export function readLedger({ root, planSetId, ticketId }) {
  try { return JSON.parse(readFileSync(ledgerPath(root, planSetId, ticketId), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// items: evaluated checklist items; progress: the worker's ticket_progress (any tickets; filtered here).
// checkpoint: object to record, null to clear, undefined to keep. restored/conflicts: arrays to record when given.
export function updateLedger({ root, planSetId, ticketId, executionId = null, items, progress, changedPaths, checkpoint, status, restored, conflicts, landed }) {
  const path = ledgerPath(root, planSetId, ticketId);
  const previous = readLedger({ root, planSetId, ticketId }) || { ticket: ticketId, plan_set: planSetId };
  const next = { ...previous, updated_at: new Date().toISOString() };
  if (executionId) next.execution_id = executionId;
  if (Array.isArray(items)) next.items = items.map(({ id, state, evidence, missing, review, source }) => ({ id, state, ...(source ? { source } : {}), ...(evidence ? { evidence } : {}), ...(missing ? { missing } : {}), ...(review ? { review: true } : {}) }));
  if (Array.isArray(progress)) {
    const mine = progress.filter((entry) => entry?.ticket === ticketId).map(({ item, state, files, notes }) => ({ item, state, files: files || [], ...(notes ? { notes } : {}) }));
    if (mine.length) next.notes = mine;
  }
  if (Array.isArray(changedPaths)) next.changed_paths = [...new Set(changedPaths)].sort();
  if (Array.isArray(landed)) next.landed_paths = [...new Set(landed)].sort();
  if (checkpoint !== undefined) next.checkpoint = checkpoint;
  if (status) next.status = status;
  if (Array.isArray(restored)) next.restored_paths = restored;
  if (Array.isArray(conflicts)) next.checkpoint_conflicts = conflicts;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return next;
}

// Paths of the ticket's checkpoint whose work already sits in HEAD: HEAD holds the checkpoint's content and differs from its base.
// Earlier-recorded landed paths are kept, because a newer checkpoint replaces the ref and covers only what was still missing.
export function landedPaths({ root, planSetId, ticketId }) {
  const ledger = readLedger({ root, planSetId, ticketId });
  const found = new Set(Array.isArray(ledger?.landed_paths) ? ledger.landed_paths : []);
  const checkpoint = ledger?.checkpoint;
  if (checkpoint?.commit && checkpoint?.base) {
    const same = (a, b, path) => { try { execFileSync('git', ['diff', '--quiet', a, b, '--', path], { cwd: root, stdio: 'ignore' }); return true; } catch { return false; } };
    for (const path of checkpoint.paths || []) if (typeof path === 'string' && same('HEAD', checkpoint.commit, path) && !same(checkpoint.base, 'HEAD', path)) found.add(path);
  }
  return [...found].sort();
}

const headOf = (cwd) => git(cwd, ['rev-parse', 'HEAD']).trim();
const refOf = (cwd, ref) => { try { return git(cwd, ['rev-parse', '--verify', '-q', ref]).trim() || null; } catch { return null; } };

// Returns { commit, base, paths } or null when nothing differs from HEAD. Never touches the real index, working tree or any branch.
export function saveCheckpoint({ root, planSetId, ticketId, worktree = root, paths }) {
  const ref = checkpointRef(planSetId, ticketId);
  const base = headOf(worktree);
  const directory = mkdtempSync(join(tmpdir(), 'harness-checkpoint-'));
  const env = { GIT_INDEX_FILE: join(directory, 'index'), GIT_AUTHOR_NAME: 'harness', GIT_AUTHOR_EMAIL: 'harness@localhost', GIT_COMMITTER_NAME: 'harness', GIT_COMMITTER_EMAIL: 'harness@localhost' };
  try {
    const candidates = [...new Set((paths || []).filter((path) => typeof path === 'string' && path && !path.startsWith('/') && !path.split('/').includes('..')))];
    const inHead = new Set(git(worktree, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...candidates]).split('\0').filter(Boolean));
    const usable = candidates.filter((path) => existsSync(join(worktree, path)) || inHead.has(path) || [...inHead].some((tracked) => tracked.startsWith(`${path}/`)));
    if (!usable.length) return null;
    git(worktree, ['read-tree', 'HEAD'], { env });
    git(worktree, ['add', '-A', '-f', '--ignore-errors', '--', ...usable], { env });
    const tree = git(worktree, ['write-tree'], { env }).trim();
    if (tree === git(worktree, ['rev-parse', 'HEAD^{tree}']).trim()) return null;
    const commit = git(worktree, ['commit-tree', tree, '-p', base, '-m', `checkpoint ${planSetId}/${ticketId}`], { env }).trim();
    git(worktree, ['update-ref', ref, commit]);
    const changed = git(worktree, ['diff', '--name-only', '-z', base, commit]).split('\0').filter(Boolean);
    return { commit, base, paths: changed };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const sameContent = (worktree, commit, path) => {
  let expected = null;
  try { expected = execFileSync('git', ['show', `${commit}:${path}`], { cwd: worktree, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* absent in commit */ }
  const file = join(worktree, path);
  const actual = existsSync(file) ? readFileSync(file) : null;
  return expected === null ? actual === null : actual !== null && expected.equals(actual);
};

// Applies the checkpoint into worktree as uncommitted (unstaged) changes. Returns { restored, conflicts, present }.
// All-or-nothing: a patch that does not apply cleanly (3-way) is not applied at all; the ref stays.
export function restoreCheckpoint({ root, planSetId, ticketId, worktree = root }) {
  const commit = refOf(worktree, checkpointRef(planSetId, ticketId));
  if (!commit) return null;
  const base = git(worktree, ['rev-parse', `${commit}^`]).trim();
  const paths = git(worktree, ['diff', '--name-only', '-z', base, commit]).split('\0').filter(Boolean);
  if (!paths.length) return { restored: [], conflicts: [], present: true };
  if (paths.every((path) => sameContent(worktree, commit, path))) return { restored: [], conflicts: [], present: true };
  const patch = execFileSync('git', ['diff', '--binary', '--full-index', base, commit], { cwd: worktree, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // Dry run against a temporary index: --3way conflicts show as unmerged entries there, not as markers in the tree.
    const directory = mkdtempSync(join(tmpdir(), 'harness-restore-'));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') };
      execFileSync('git', ['read-tree', 'HEAD'], { cwd: worktree, env, stdio: 'ignore' });
      try { execFileSync('git', ['apply', '--3way', '--cached'], { cwd: worktree, env, input: patch, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { throw Object.assign(error, { dry: true }); }
      const unmerged = execFileSync('git', ['ls-files', '-u', '-z'], { cwd: worktree, env, encoding: 'utf8' }).split('\0').filter(Boolean).map((line) => line.split('\t')[1]);
      if (unmerged.length) return { restored: [], conflicts: [...new Set(unmerged)], present: false };
    } finally { rmSync(directory, { recursive: true, force: true }); }
    execFileSync('git', ['apply', '--3way'], { cwd: worktree, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    // A partial application would leave markers and index entries behind; undo only what this apply staged for these paths.
    return { restored: [], conflicts: paths, present: false, reason: String(error.stderr || error.message).trim().slice(0, 300) };
  }
  try { git(worktree, ['reset', '-q', '--', ...paths]); } catch { /* index entries stay; the changes are in the tree */ }
  return { restored: paths, conflicts: [], present: false };
}

export function dropCheckpoint({ root, planSetId, ticketId, worktree = root }) {
  if (!refOf(worktree, checkpointRef(planSetId, ticketId))) return false;
  git(worktree, ['update-ref', '-d', checkpointRef(planSetId, ticketId)]);
  return true;
}

// Compact "Progress so far" text for a ticket handoff or assignment; '' without a ledger entry worth showing.
// reopened: the ticket's document changed or another ticket handed findings back, so what was done before proves nothing now.
export function renderProgress(ledger, { reopened = false } = {}) {
  if (ledger && reopened) ledger = { ...ledger, items: (ledger.items || []).filter((item) => item.state !== 'done'), notes: (ledger.notes || []).filter((note) => note.state !== 'done') };
  if (!ledger || (!ledger.items?.length && !ledger.notes?.length && !ledger.restored_paths?.length && !ledger.checkpoint_conflicts?.length)) return '';
  const done = (ledger.items || []).filter((item) => item.state === 'done').map((item) => item.id);
  const remaining = (ledger.items || []).filter((item) => item.state !== 'done');
  const lines = ['## Progress so far (runner ledger; do not redo done items)'];
  if (done.length) lines.push(`- Done: ${done.join(', ')}`);
  if (remaining.length) lines.push(`- Remaining: ${remaining.map((item) => `${item.id}${item.missing ? ` (${item.missing})` : ''}`).join('; ')}`);
  if (ledger.restored_paths?.length) lines.push(`- Restored from checkpoint, uncommitted in your tree: ${ledger.restored_paths.join(', ')}`);
  if (ledger.checkpoint_conflicts?.length) lines.push(`- Checkpoint did not apply (conflicts), reimplement these from the checkpoint commit ${ledger.checkpoint?.commit || ''} (git show <commit>:<path>): ${ledger.checkpoint_conflicts.join(', ')}`);
  for (const note of ledger.notes || []) lines.push(`- Note ${note.item} [${note.state}]${note.files?.length ? ` ${note.files.join(', ')}` : ''}${note.notes ? `: ${note.notes}` : ''}`);
  return lines.join('\n');
}

// Finish-gate helper: evaluates every assigned ticket (any result status), updates ledgers, checkpoints tickets not accepted as completed.
// Returns the decisions. Batch: the ticket worktree (when it still exists) else the integrated receipt paths in root; single: commit_request + own_modules changes in root.
// record: false only judges (the `receive` gate, while the worker can still repair); nothing is written.
export async function recordTicketFinish({ root, planSetId, input, raw, executionId, record = true }) {
  const { evaluateChecklist, ticketDecision } = await import('./ticket-checklist.mjs');
  const { readScope } = await import('./read-scope.mjs');
  const assigned = input.context?.plan_ids || [input.context?.plan_id].filter(Boolean);
  const success = raw.status === 'completed' && raw.code === 'OK';
  const completedIds = success ? (input.context?.plan_ids ? (raw.result?.completed_plan_ids || []) : assigned) : [];
  const deferredList = Array.isArray(raw.result?.deferred_tickets) ? raw.result.deferred_tickets : [];
  const decisions = [];
  let findings = input.context?.handback_findings || {};
  // Findings about contracts the ticket never owned go to the blocked ticket instead (settled by the finish gate).
  if (Object.keys(findings).length && !raw.result?.commit_request && await (await import('./stage-reopen.mjs')).misattributedHandback({ root, input }).catch(() => null)) findings = {};
  for (const planId of assigned) {
    const completed = completedIds.includes(planId);
    const worktree = input.context?.ticket_worktrees?.[planId];
    const hasWorktree = Boolean(worktree && existsSync(join(worktree, '.git')));
    const receipts = receiptPaths(root, planSetId, planId) || [];
    const requested = input.context?.plan_ids ? [] : (raw.result?.commit_request?.paths || []);
    const ownModules = (await readScope({ root, planSetId, planId }).catch(() => null))?.own_modules || null;
    let changedPaths = [...requested, ...receipts];
    if (hasWorktree) { try { changedPaths = [...changedPaths, ...statusPaths(worktree)]; } catch { /* worktree unreadable */ } }
    else if (!input.context?.plan_ids && ownModules?.length) { try { changedPaths = [...changedPaths, ...statusPaths(root, ownModules)]; } catch { /* no status */ } }
    const thisRun = [...changedPaths];
    let landed = [];
    try { landed = landedPaths({ root, planSetId, ticketId: planId }); changedPaths = [...changedPaths, ...landed]; } catch { /* no ledger */ }
    const deferred = deferredList.find((entry) => entry?.ticket === planId);
    const items = completed || !deferred ? await evaluateChecklist({ root, planSetId, planId, progress: raw.result?.ticket_progress, changedPaths, earlierPaths: committedPaths({ root, planSetId, ticketId: planId }), ownModules, claimed: completed, findings: findings[planId], thisRunPaths: thisRun }).catch(() => []) : [];
    const decision = { ...ticketDecision({ ticket: planId, completed, deferred, items }), changed_paths: [...new Set(changedPaths)] };
    decisions.push(decision);
    if (!record) continue;
    try {
      let checkpoint;
      if (!(decision.ok && !decision.deferred)) {
        const source = receipts.length ? { cwd: root, paths: receipts } : { cwd: hasWorktree ? worktree : root, paths: changedPaths };
        const saved = saveCheckpoint({ root, planSetId, ticketId: planId, worktree: source.cwd, paths: source.paths });
        if (saved) checkpoint = saved;
      }
      updateLedger({ root, planSetId, ticketId: planId, executionId, items, progress: raw.result?.ticket_progress, changedPaths, checkpoint, landed, status: 'in_progress' });
    } catch { /* the ledger is advisory; never block the gate */ }
  }
  return decisions;
}

// Earlier implementation commits (`tactical-code: <plan set>/<ticket>[,<ticket>]`): [{ sha, tickets, files }].
// added: only the files each commit created.
export function tacticalCommits({ root, planSetId, added = false }) {
  try {
    const prefix = `tactical-code: ${planSetId}/`;
    const commits = [];
    for (const entry of git(root, ['log', '--name-only', ...(added ? ['--diff-filter=A'] : []), '--format=%x01%h%x02%s', '--fixed-strings', `--grep=${prefix}`]).split('\x01').filter(Boolean)) {
      const [head, ...files] = entry.split('\n').filter(Boolean);
      const [sha, subject = ''] = head.split('\x02');
      if (subject.startsWith(prefix)) commits.push({ sha, tickets: subject.slice(prefix.length).split(',').map((id) => id.trim()), files });
    }
    return commits;
  } catch { return []; }
}

// Files of the ticket's earlier implementation commits.
export function committedPaths({ root, planSetId, ticketId }) {
  const paths = new Set();
  for (const commit of tacticalCommits({ root, planSetId })) if (commit.tickets.includes(ticketId)) for (const file of commit.files) paths.add(file);
  return [...paths];
}

function statusPaths(cwd, scope = null) {
  const out = git(cwd, ['status', '--porcelain', '-z', '-uall', ...(scope ? ['--', ...scope] : [])]).split('\0').filter(Boolean);
  const paths = [];
  for (let index = 0; index < out.length; index += 1) {
    const entry = out[index];
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') index += 1;
  }
  return paths;
}

export function completeTicket({ root, planSetId, ticketId }) {
  try { updateLedger({ root, planSetId, ticketId, status: 'completed', checkpoint: null }); dropCheckpoint({ root, planSetId, ticketId }); } catch { /* advisory */ }
}

// Batch gate: files that only a not-completed assigned ticket changed must not ride in the commit request (shared files are fine).
export function foreignTicketPaths(root, planSetId, assigned, completedIds, requested, decisions = null) {
  const asked = new Set(Array.isArray(requested) ? requested : []);
  const done = new Set(completedIds || []);
  const changed = (ticket) => { const judged = decisions?.find((decision) => decision.ticket === ticket)?.changed_paths; if (judged) return judged; try { return readLedger({ root, planSetId, ticketId: ticket })?.changed_paths || []; } catch { return []; } };
  const owned = new Set((assigned || []).filter((ticket) => done.has(ticket)).flatMap(changed));
  return (assigned || []).filter((ticket) => !done.has(ticket))
    .map((ticket) => ({ ticket, paths: changed(ticket).filter((path) => asked.has(path) && !owned.has(path)) })).filter((entry) => entry.paths.length);
}

// Batch gate shared by `receive` (the worker can still repair) and `finish`: completed_plan_ids and commit_request must name
// the same integrated work. Returns { gate, errors, instruction } or null.
export function normalizePlanId(id, planIds) {
  if (typeof id !== 'string' || planIds.includes(id)) return id;
  const bare = id.trim().replace(/^.*[\\/]/, '').replace(/\.md$/i, '').replace(/[`'"]/g, '');
  return planIds.find((plan) => plan === bare) || planIds.find((plan) => plan.toLowerCase() === bare.toLowerCase()) || id;
}

export function ticketBatchRejection({ root, input, raw, decisions = null }) {
  const planIds = input.context.plan_ids, planSetId = input.context.plan_set_id;
  const paths = raw.result?.commit_request?.paths;
  // Spelling of a plan id (case, `.md` suffix, path prefix) is Harness's to fix; an id matching no plan stays refused.
  if (Array.isArray(raw.result?.completed_plan_ids)) raw.result.completed_plan_ids = raw.result.completed_plan_ids.map((id) => normalizePlanId(id, planIds));
  const done = raw.result?.completed_plan_ids || [];
  const reject = (code, message, instruction) => ({ gate: 'ticket_batch_check', errors: [{ code, message }], ...(instruction ? { instruction } : {}) });
  if ((!done.length && !raw.result?.deferred_tickets?.length) || done.some((plan) => !planIds.includes(plan))) return reject('COMPLETED_PLAN_IDS_INVALID', `result.completed_plan_ids must list the integrated tickets out of ${planIds.join(', ')}`);
  let uncommitted = uncommittedBatchPlans(root, planSetId, done, paths);
  // A batch of one without a commit_request (its code already landed, or its BIZ items pass) is judged by the single-ticket credit.
  if (planIds.length === 1 && !raw.result?.commit_request) uncommitted = uncommitted.filter((planId) => receiptPaths(root, planSetId, planId));
  const foreign = foreignTicketPaths(root, planSetId, planIds, done, paths, decisions);
  if (foreign.length) return reject('FOREIGN_TICKET_PATHS', `commit_request.paths holds files that only tickets outside completed_plan_ids changed: ${foreign.map(({ ticket, paths: list }) => `${ticket} -> ${list.join(', ')}`).join('; ')}`,
    'List each such ticket in result.completed_plan_ids with its checklist evidence in ticket_progress, or remove its paths from commit_request.paths (its work stays in its ticket worktree and checkpoint). Then submit again.');
  if (uncommitted.length) return reject('TICKET_CHANGES_NOT_REQUESTED', `Changes of these tickets are not all in commit_request.paths, or the ticket was not integrated: ${uncommitted.join(', ')}`,
    'Integrate each completed ticket with harness-ticket-integrate.mjs and list every path it reported in result.commit_request.paths, or remove the ticket from result.completed_plan_ids. Then submit again.');
  return null;
}
