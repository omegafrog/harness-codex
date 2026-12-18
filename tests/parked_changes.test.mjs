import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { SETUP } from './support/consumer-workflow.mjs';
import { parkForeignChanges, restoreParkedChanges } from '../.harness/src/workflow/parked-changes.mjs';
import { ticketOwnerErrors } from '../.harness/src/workflow/stage-reopen.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'park-'));
  git(root, 'init', '-q');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/a.txt'), 'l1\nl2\nl3\nl4\nl5\n');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  writeFileSync(join(root, 'src/a.txt'), 'l1\nl2\nl3\nl4\nL5 mine\n');
  writeFileSync(join(root, 'src/new.txt'), 'new\n');
  return root;
}
const park = (root) => parkForeignChanges({ root, planSetId: 'ps', ownerTicket: 'down', fromTicket: 'up', paths: ['src/a.txt', 'src/new.txt'] });

test('park keeps both files in a ref, cleans the workspace and writes a record', () => {
  const root = repo();
  const record = park(root);
  assert.equal(git(root, 'show', `${record.ref}:src/new.txt`), 'new\n');
  assert.match(git(root, 'show', `${record.ref}:src/a.txt`), /L5 mine/);
  assert.equal(git(root, 'status', '--porcelain', '--', 'src'), '');
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.io/parked-changes/ps/down.json'), 'utf8')).paths, ['src/a.txt', 'src/new.txt']);
});

test('restore puts the files back and removes ref and record', () => {
  const root = repo();
  const { ref } = park(root);
  const result = restoreParkedChanges({ root, planSetId: 'ps', ownerTicket: 'down' });
  assert.deepEqual(result.conflicts, []);
  assert.match(readFileSync(join(root, 'src/a.txt'), 'utf8'), /L5 mine/);
  assert.equal(readFileSync(join(root, 'src/new.txt'), 'utf8'), 'new\n');
  assert.equal(existsSync(join(root, '.io/parked-changes/ps/down.json')), false);
  assert.throws(() => git(root, 'rev-parse', '--verify', '-q', ref));
});

test('restore merges a disjoint concurrent change and reports a real conflict', () => {
  const root = repo();
  const { ref } = park(root);
  writeFileSync(join(root, 'src/a.txt'), 'l1 other\nl2\nl3\nl4\nl5\n');
  writeFileSync(join(root, 'src/new.txt'), 'different\n');
  const result = restoreParkedChanges({ root, planSetId: 'ps', ownerTicket: 'down' });
  assert.deepEqual(result.conflicts, ['src/new.txt']);
  assert.equal(readFileSync(join(root, 'src/a.txt'), 'utf8'), 'l1 other\nl2\nl3\nl4\nL5 mine\n');
  assert.equal(readFileSync(join(root, 'src/new.txt'), 'utf8'), 'different\n');
  assert.equal(git(root, 'rev-parse', '--verify', ref).length > 0, true);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.io/parked-changes/ps/down.json'), 'utf8')).paths, ['src/new.txt']);
});

function planRoot() {
  const root = repo();
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), SETUP);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  writeFileSync(join(root, 'docs/plans/ps/up.md'), '---\nstatus: planned\n---\n# up\n');
  writeFileSync(join(root, 'docs/plans/ps/down.md'), '---\nstatus: planned\n---\n# down\n\n## 의존성\n\n선행 `up`\n');
  return root;
}
const handback = (extra) => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-code', owner_ticket: 'down', dependency_gap: 'g', other_dependency_gaps: [], missing_contracts: [], ...extra } });
const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'up' } };

test('downstream owner with dirty foreign_paths is accepted; without them it is rejected', async () => {
  const root = planRoot();
  assert.equal(await ticketOwnerErrors({ root, input, raw: handback({ foreign_paths: ['src/a.txt'] }) }), null);
  const errors = await ticketOwnerErrors({ root, input, raw: handback({}) });
  assert.ok(errors.some((e) => e.path === '$.result.owner_ticket'));
});

test('a foreign path that is not dirty is rejected by name', async () => {
  const root = planRoot();
  const errors = await ticketOwnerErrors({ root, input, raw: handback({ foreign_paths: ['src/a.txt', 'src/missing.txt', '.harness/x'] }) });
  assert.deepEqual(errors.map((e) => e.path), ['$.result.foreign_paths[1]', '$.result.foreign_paths[2]']);
});

test('batch restore goes into the ticket worktree, created first, and main stays untouched', async () => {
  const { ensureTicketWorktrees, ticketWorktreePaths } = await import('../.harness/src/workflow/ticket-batch.mjs');
  const root = repo();
  park(root);
  const paths = ensureTicketWorktrees(root, 'exec1', ['down', 'other'], 'ps');
  const worktree = ticketWorktreePaths(root, 'exec1', ['down', 'other']).down;
  assert.equal(paths.down, worktree);
  assert.ok(existsSync(join(worktree, '.git')));
  assert.ok(restoreParkedChanges({ root, planSetId: 'ps', ownerTicket: 'down', target: worktree }));
  assert.equal(readFileSync(join(worktree, 'src/new.txt'), 'utf8'), 'new\n');
  assert.equal(existsSync(join(root, 'src/new.txt')), false);
  assert.equal(ensureTicketWorktrees(root, 'exec1', ['down', 'other'], 'ps').down, worktree);
  assert.ok(existsSync(join(worktree, 'src/new.txt')));
});

test('missing_contracts in no document: restored changes make it this ticket own work, otherwise the design is suggested', async () => {
  const root = planRoot();
  const raw = handback({ foreign_paths: undefined, missing_contracts: ['Ghost.type'] });
  const plain = await ticketOwnerErrors({ root, input, raw });
  assert.match(plain.find((e) => e.path.includes('missing_contracts')).expected, /name the design stage/);
  const restored = await ticketOwnerErrors({ root, input: { ...input, context: { ...input.context, restored_changes: { ref: 'r' } } }, raw });
  const message = restored.find((e) => e.path.includes('missing_contracts')).expected;
  assert.match(message, /restored changes/);
  assert.match(message, /implement it in this ticket/);
  assert.doesNotMatch(message, /design stage/);
});
