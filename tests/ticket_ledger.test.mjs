import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointRef, dropCheckpoint, readLedger, renderProgress, restoreCheckpoint, saveCheckpoint, updateLedger } from '../.harness/src/workflow/ticket-ledger.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const put = (dir, path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'ledger-'));
  git(root, 'init', '-q', '-b', 'main');
  put(root, 'a.txt', 'one\ntwo\nthree\n'); put(root, 'gone.txt', 'x\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
  return root;
}
const P = 'ps', T = 'T-1';

test('save keeps index, tree and branch untouched; ref and ledger record it', () => {
  const root = repo();
  put(root, 'a.txt', 'one\nTWO\nthree\n'); put(root, 'new/b.txt', 'b\n'); execFileSync('rm', [join(root, 'gone.txt')]);
  const before = git(root, 'status', '--porcelain');
  const head = git(root, 'rev-parse', 'HEAD');
  const saved = saveCheckpoint({ root, planSetId: P, ticketId: T, paths: ['a.txt', 'new/b.txt', 'gone.txt'] });
  assert.equal(git(root, 'rev-parse', checkpointRef(P, T)), saved.commit);
  assert.equal(saved.base, head);
  assert.deepEqual(saved.paths.sort(), ['a.txt', 'gone.txt', 'new/b.txt']);
  assert.equal(git(root, 'status', '--porcelain'), before);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'log', '--oneline', '-1', '--format=%s'), 'init');
  assert.equal(saveCheckpoint({ root, planSetId: P, ticketId: 'T-2', paths: ['a.txt'] }) !== null, true);
  const clean = repo();
  assert.equal(saveCheckpoint({ root: clean, planSetId: P, ticketId: T, paths: ['a.txt'] }), null);
  const ledger = updateLedger({ root, planSetId: P, ticketId: T, executionId: 'e1', items: [{ id: 'test:x', state: 'done', evidence: 'x' }, { id: 'as:AS-1', state: 'remaining', missing: 'no files' }], progress: [{ ticket: T, item: 'as:AS-1', state: 'remaining', files: ['a.txt'], notes: 'field is int' }], changedPaths: saved.paths, checkpoint: saved, status: 'in_progress' });
  assert.equal(readLedger({ root, planSetId: P, ticketId: T }).checkpoint.commit, saved.commit);
  const text = renderProgress(ledger);
  assert.match(text, /Done: test:x/); assert.match(text, /Remaining: as:AS-1 \(no files\)/); assert.match(text, /field is int/);
  assert.throws(() => readLedger({ root, planSetId: '../x', ticketId: T }));
});

test('restore into a fresh worktree at the same HEAD, then drop', () => {
  const root = repo();
  put(root, 'a.txt', 'one\nTWO\nthree\n'); put(root, 'new/b.txt', 'b\n'); execFileSync('rm', [join(root, 'gone.txt')]);
  saveCheckpoint({ root, planSetId: P, ticketId: T, paths: ['a.txt', 'new/b.txt', 'gone.txt'] });
  const wt = join(mkdtempSync(join(tmpdir(), 'ledger-wt-')), 'w');
  git(root, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
  const result = restoreCheckpoint({ root, planSetId: P, ticketId: T, worktree: wt });
  assert.deepEqual(result.restored.sort(), ['a.txt', 'gone.txt', 'new/b.txt']);
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
  assert.equal(existsSync(join(wt, 'gone.txt')), false);
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), '');
  assert.equal(restoreCheckpoint({ root, planSetId: P, ticketId: T, worktree: wt }).present, true);
  assert.equal(dropCheckpoint({ root, planSetId: P, ticketId: T }), true);
  assert.equal(restoreCheckpoint({ root, planSetId: P, ticketId: T, worktree: wt }), null);
});

test('restore after HEAD moved applies 3-way; a real conflict is reported and leaves the tree clean', () => {
  const root = repo();
  put(root, 'a.txt', 'one\ntwo\nthree\nfour\n');
  saveCheckpoint({ root, planSetId: P, ticketId: T, paths: ['a.txt'] });
  git(root, 'checkout', '-q', '--', 'a.txt');
  put(root, 'a.txt', 'zero\none\ntwo\nthree\n'); git(root, 'commit', '-qam', 'moved');
  const ok = restoreCheckpoint({ root, planSetId: P, ticketId: T, worktree: root });
  assert.deepEqual(ok.restored, ['a.txt']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'zero\none\ntwo\nthree\nfour\n');

  const other = repo();
  put(other, 'a.txt', 'one\nMINE\nthree\n');
  saveCheckpoint({ root: other, planSetId: P, ticketId: T, paths: ['a.txt'] });
  git(other, 'checkout', '-q', '--', 'a.txt');
  put(other, 'a.txt', 'one\nTHEIRS\nthree\n'); git(other, 'commit', '-qam', 'moved');
  const bad = restoreCheckpoint({ root: other, planSetId: P, ticketId: T, worktree: other });
  assert.deepEqual(bad.conflicts, ['a.txt']);
  assert.equal(readFileSync(join(other, 'a.txt'), 'utf8'), 'one\nTHEIRS\nthree\n');
  assert.equal(git(other, 'status', '--porcelain'), '');
  assert.ok(git(other, 'rev-parse', checkpointRef(P, T)));
});

test('normalizePlanId fixes case, .md suffix and path prefix but not an unknown id', async () => {
  const { normalizePlanId } = await import('../.harness/src/workflow/ticket-ledger.mjs');
  const ids = ['T-01', 'T-02'];
  assert.equal(normalizePlanId('docs/plans/set/t-01.md', ids), 'T-01');
  assert.equal(normalizePlanId('`T-02`', ids), 'T-02');
  assert.equal(normalizePlanId('T-09', ids), 'T-09');
});
