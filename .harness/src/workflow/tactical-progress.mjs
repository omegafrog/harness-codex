// ADR-017 D3/D4: tactical-code retries are counted by attempts without progress, and a progressing attempt is continued in the same worker.
// Progress is structural: the ticket ledger gained done items or changed paths, or a checkpoint or ticket commit appeared since the last evaluation.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readLedger, renderProgress } from './ticket-ledger.mjs';

export const MAX_TICKET_ATTEMPTS = 12;
export const MAX_WORKER_CONTINUATIONS = 4;
const statePath = (root) => join(root, '.io/runtime/orchestrator/tactical-progress.json');
const read = (root) => { try { return JSON.parse(readFileSync(statePath(root), 'utf8')) || {}; } catch { return {}; } };
function write(root, value) {
  const path = statePath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}
const git = (root, args) => { const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000 }); return run.status === 0 ? run.stdout.trim() : ''; };

// ticketKey: `<plan_set>/<ticket>`. Returns the structural facts compared between attempts.
export function ticketSnapshot({ root, planSetId, ticketId, resultCommit = null }) {
  const ledger = readLedger({ root, planSetId, ticketId }) || {};
  const head = git(root, ['rev-parse', 'HEAD']) || null;
  const subject = head ? git(root, ['log', '-1', '--format=%s', head]) : '';
  const ticketCommit = head && subject.startsWith(`tactical-code: ${planSetId}/`) && subject.split(/[/,\s]+/).includes(ticketId) ? head : null;
  return {
    done: (ledger.items || []).filter((item) => item.state === 'done').length,
    changed: (ledger.changed_paths || []).length,
    checkpoint: ledger.checkpoint?.commit ?? null,
    commit: resultCommit || ticketCommit,
  };
}

export function madeProgress(before, after) {
  if (!after) return false;
  const base = before || { done: 0, changed: 0, checkpoint: null, commit: null };
  return after.done > base.done || after.changed > base.changed || Boolean(after.checkpoint && after.checkpoint !== base.checkpoint) || Boolean(after.commit && after.commit !== base.commit);
}

// Evaluates one finished attempt of a ticket: stores the new baseline and returns { progress, total, capped, continuations }.
export function evaluateAttempt({ root, planSetId, ticketId, resultCommit = null, agentId = null }) {
  const key = `${planSetId}/${ticketId}`;
  const all = read(root);
  const record = all[key] || { total: 0, snapshot: null, worker: null };
  const snapshot = ticketSnapshot({ root, planSetId, ticketId, resultCommit });
  const progress = madeProgress(record.snapshot, snapshot);
  const total = (record.total || 0) + 1;
  const worker = agentId && record.worker?.agent_id === agentId ? record.worker : { agent_id: agentId, continuations: 0 };
  all[key] = { total, snapshot: { ...snapshot, commit: snapshot.commit ?? record.snapshot?.commit ?? null }, worker };
  write(root, all);
  return { progress, total, capped: total > MAX_TICKET_ATTEMPTS, continuations: worker.continuations, key };
}

// Notes that the same worker was given another attempt.
export function recordContinuation({ root, key, agentId }) {
  const all = read(root);
  const record = all[key];
  if (!record) return;
  record.worker = { agent_id: agentId, continuations: (record.worker?.agent_id === agentId ? record.worker.continuations : 0) + 1 };
  write(root, all);
}

export const mayContinueWorker = (evaluation, agentId) => Boolean(evaluation.progress && !evaluation.capped && agentId?.startsWith('/root/') && evaluation.continuations < MAX_WORKER_CONTINUATIONS);

// The follow-up message body: ledger progress plus the remaining checklist.
export function continuationText({ root, planSetId, ticketId }) {
  return renderProgress(readLedger({ root, planSetId, ticketId })) || 'Progress is recorded in the ticket ledger; continue with the remaining items.';
}

// Whether a failed run left nothing behind. A ticket run lists no artifacts: its commit or recorded progress shows what it did.
export const producedNothing = ({ status, artifacts, attempt, commit }) => status === 'failed' && Array.isArray(artifacts) && artifacts.length === 0 && !attempt?.progress && !commit;
