import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateLedger } from '../.harness/src/workflow/ticket-ledger.mjs';
import { MAX_TICKET_ATTEMPTS, MAX_WORKER_CONTINUATIONS, continuationText, evaluateAttempt, mayContinueWorker, producedNothing, recordContinuation } from '../.harness/src/workflow/tactical-progress.mjs';

const PS = 'ps1', T = 'rag';
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'tactical-progress-'));
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'n');
  writeFileSync(join(root, 'a.txt'), '1'); git('add', '.'); git('commit', '-qm', 'init');
  return { root, git };
}
const items = (done, total = 6) => Array.from({ length: total }, (_, i) => ({ id: `AS-${i + 1}`, state: i < done ? 'done' : 'open' }));
const attempt = (root, agentId = '/root/w1') => evaluateAttempt({ root, planSetId: PS, ticketId: T, agentId });

test('D4: attempts that gain done items are progress; a repeat with the same state is not', () => {
  const { root } = repo();
  assert.equal(attempt(root).progress, false);
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(2) });
  assert.equal(attempt(root).progress, true);
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(4) });
  assert.equal(attempt(root).progress, true);
  assert.equal(attempt(root).progress, false);
});

test('D4: a new ticket commit or checkpoint or changed path is progress', () => {
  const { root, git } = repo();
  attempt(root);
  writeFileSync(join(root, 'b.txt'), '2'); git('add', '.'); git('commit', '-qm', `tactical-code: ${PS}/${T}`);
  assert.equal(attempt(root).progress, true);
  assert.equal(attempt(root).progress, false);
  updateLedger({ root, planSetId: PS, ticketId: T, changedPaths: ['x.js'] });
  assert.equal(attempt(root).progress, true);
  updateLedger({ root, planSetId: PS, ticketId: T, checkpoint: { commit: 'abc' } });
  assert.equal(attempt(root).progress, true);
  assert.equal(evaluateAttempt({ root, planSetId: PS, ticketId: T, resultCommit: 'f00' }).progress, true);
});

test('D4: a commit for another ticket is not progress', () => {
  const { root, git } = repo();
  attempt(root);
  writeFileSync(join(root, 'b.txt'), '2'); git('add', '.'); git('commit', '-qm', `tactical-code: ${PS}/other`);
  assert.equal(attempt(root).progress, false);
});

test('D4: the absolute attempt cap holds even while every attempt progresses', () => {
  const { root } = repo();
  let last;
  for (let i = 1; i <= MAX_TICKET_ATTEMPTS + 1; i += 1) {
    updateLedger({ root, planSetId: PS, ticketId: T, changedPaths: Array.from({ length: i }, (_, k) => `f${k}`) });
    last = attempt(root);
    assert.equal(last.progress, true);
    assert.equal(last.capped, i > MAX_TICKET_ATTEMPTS);
  }
  assert.equal(last.capped, true);
});

test('D3: a progressing failure continues the same bound worker up to the continuation limit, then rotates', () => {
  const { root } = repo();
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(1) });
  let evaluation = attempt(root);
  assert.equal(mayContinueWorker(evaluation, '/root/w1'), true);
  for (let i = 0; i < MAX_WORKER_CONTINUATIONS; i += 1) recordContinuation({ root, key: evaluation.key, agentId: '/root/w1' });
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(2) });
  evaluation = attempt(root);
  assert.equal(evaluation.progress, true);
  assert.equal(mayContinueWorker(evaluation, '/root/w1'), false);
  // A different (fresh) worker starts its own continuation count.
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(3) });
  evaluation = attempt(root, '/root/w2');
  assert.equal(mayContinueWorker(evaluation, '/root/w2'), true);
});

test('D3: no progress, no worker, or a non-bound worker id gives a fresh worker; the follow-up carries the ledger progress', () => {
  const { root } = repo();
  updateLedger({ root, planSetId: PS, ticketId: T, items: items(2) });
  const evaluation = attempt(root);
  assert.equal(mayContinueWorker(evaluation, null), false);
  assert.equal(mayContinueWorker(evaluation, 'claude-agent-1'), false);
  assert.equal(mayContinueWorker(attempt(root), '/root/w1'), false);
  const text = continuationText({ root, planSetId: PS, ticketId: T });
  assert.match(text, /Done: AS-1, AS-2/);
  assert.match(text, /Remaining: AS-3/);
});

test('a failed ticket run that committed or recorded progress is not told that it changed nothing', () => {
  const failed = { status: 'failed', artifacts: [], attempt: null, commit: null };
  assert.equal(producedNothing(failed), true);
  assert.equal(producedNothing({ ...failed, commit: 'abc' }), false);
  assert.equal(producedNothing({ ...failed, attempt: { progress: true } }), false);
  assert.equal(producedNothing({ ...failed, artifacts: ['a.md'] }), false);
});
