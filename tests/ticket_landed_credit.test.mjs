import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foreignTicketPaths, landedPaths, saveCheckpoint, updateLedger, readLedger } from '../.harness/src/workflow/ticket-ledger.mjs';
import { commitCredit } from '../.harness/src/workflow/stage-commit.mjs';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
const put = (dir, path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
const P = 'ps', T = 'T-1';
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'landed-'));
  git(root, 'init', '-q', '-b', 'main'); put(root, 'a.txt', '1\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
  return root;
}

test('checkpoint paths whose content landed in HEAD are landed; others are not', () => {
  const root = repo();
  put(root, 'a.txt', '2\n'); put(root, 'b.txt', 'b\n');
  const saved = saveCheckpoint({ root, planSetId: P, ticketId: T, paths: ['a.txt', 'b.txt'] });
  updateLedger({ root, planSetId: P, ticketId: T, checkpoint: saved });
  assert.deepEqual(landedPaths({ root, planSetId: P, ticketId: T }), []);
  git(root, 'add', 'a.txt'); git(root, 'commit', '-qm', 'land a');
  assert.deepEqual(landedPaths({ root, planSetId: P, ticketId: T }), ['a.txt']);
  updateLedger({ root, planSetId: P, ticketId: T, landed: ['a.txt'], checkpoint: null });
  assert.deepEqual(landedPaths({ root, planSetId: P, ticketId: T }), ['a.txt']);
});

test('commitCredit makes an empty commit and records commit_sha; staged files refuse it', async () => {
  const root = repo();
  const rawPath = join(root, 'raw.json');
  writeFileSync(rawPath, JSON.stringify({ result: {} }));
  put(root, 's.txt', 's\n'); git(root, 'add', 's.txt');
  await assert.rejects(commitCredit({ root, rawPath, message: 'm' }), /staged files/);
  git(root, 'reset', '-q');
  const sha = await commitCredit({ root, rawPath, message: 'tactical-code: ps/T-1', body: 'Credits T-1' });
  assert.equal(sha, git(root, 'rev-parse', 'HEAD'));
  assert.equal(JSON.parse(readFileSync(rawPath, 'utf8')).result.commit_sha, sha);
  assert.match(git(root, 'log', '-1', '--format=%B'), /Credits T-1/);
});

test('foreignTicketPaths flags exclusive paths of a not-completed ticket, not shared ones', () => {
  const root = repo();
  updateLedger({ root, planSetId: P, ticketId: 'A', changedPaths: ['shared.js', 'a.js'] });
  updateLedger({ root, planSetId: P, ticketId: 'B', changedPaths: ['shared.js', 'b1.js', 'b2.js'] });
  const found = foreignTicketPaths(root, P, ['A', 'B'], ['A'], ['a.js', 'shared.js', 'b1.js']);
  assert.deepEqual(found, [{ ticket: 'B', paths: ['b1.js'] }]);
  assert.deepEqual(foreignTicketPaths(root, P, ['A', 'B'], ['A'], ['a.js', 'shared.js']), []);
  assert.equal(readLedger({ root, planSetId: P, ticketId: 'A' }).changed_paths.length, 2);
});
