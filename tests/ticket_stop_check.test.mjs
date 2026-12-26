import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ticketStopCheck, MAX_STOP_CHECKS } from '../.harness/src/workflow/ticket-stop-check.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ticket-stop-'));
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  writeFileSync(join(root, 'docs/plans/ps/t1.md'), '# t1\n\nAS-01: the service calls `Evidence.recordFailure` and `Evidence.planRetry`.\n');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/Base.java'), 'class Base {}\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  const base = join(root, '.io/ticket-worktrees/exec-1');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, '.plan-set'), 'ps');
  git(root, 'worktree', 'add', '-q', '--detach', join(base, 't1'), 'HEAD');
  const directory = join(root, '.io/runtime/executions/exec-1');
  mkdirSync(directory, { recursive: true });
  return { root, worktree: join(base, 't1'), directory };
}
const line = (progress) => `Done.\n${JSON.stringify({ ticket: 't1', ticket_progress: progress, prerequisite_gaps: [] })}`;

test('an implementer that ends its turn with a ticket item missing is sent back, and one that declares it remaining is not', async () => {
  const { root, worktree, directory } = fixture();
  const check = (result) => ticketStopCheck({ root, executionId: 'exec-1', directory, result });

  writeFileSync(join(worktree, 'src/Evidence.java'), 'class Evidence { void recordFailure() {} }\n');
  const sent = await check(line([{ item: 'as:AS-01', state: 'done', files: ['src/Evidence.java'] }]));
  assert.match(sent.block, /ticket t1 .* not done/);
  assert.match(sent.block, /name:planRetry/, 'the method the ticket names and no file holds');
  assert.doesNotMatch(sent.block, /name:recordFailure/);

  const unfiled = await check(line([]));
  assert.match(unfiled.block, /name:planRetry/, 'the changed files already satisfy the AS, so only the named method is missing');
  assert.doesNotMatch(unfiled.block, /as:AS-01/);
  const noFiles = await check(line([{ item: 'as:AS-01', state: 'done' }]));
  assert.match(noFiles.block, /as:AS-01: no result.ticket_progress entry with state done and the files/, 'a done AS entry without files');

  assert.equal(await check(line([{ item: 'as:AS-01', state: 'done', files: ['src/Evidence.java'] }, { item: 'name:planRetry', state: 'remaining', notes: 'the retry policy is not decided in the design' }])), null,
    'an item the implementer declares remaining with what stops it ends the turn');

  writeFileSync(join(worktree, 'src/Evidence.java'), 'class Evidence { void recordFailure() {} void planRetry() {} }\n');
  assert.equal(await check(line([{ item: 'as:AS-01', state: 'done', files: ['src/Evidence.java'] }])), null, 'everything done');

  assert.match((await check('Done, no JSON line.')).block, /no last line with the JSON object/);
  assert.equal(await check(`${JSON.stringify({ ticket: 'gone', ticket_progress: [] })}`), null, 'an integrated ticket has no worktree to check');
});

test('the implementer is sent back at most a fixed number of times per ticket', async () => {
  const { root, directory } = fixture();
  const check = () => ticketStopCheck({ root, executionId: 'exec-1', directory, result: line([]) });
  for (let index = 0; index < MAX_STOP_CHECKS; index += 1) assert.ok((await check())?.block);
  assert.equal(await check(), null);
  assert.equal(JSON.parse(readFileSync(join(directory, 'ticket-stop-checks.json'), 'utf8')).t1, MAX_STOP_CHECKS);
});

test('the items come from the workspace tickets.json, which a ticket worktree does not have', async () => {
  const { root, worktree, directory } = fixture();
  // The ticket text names AS-02 of another ticket; tickets.json (not committed, so only in the workspace) gives this ticket AS-01.
  writeFileSync(join(root, 'docs/plans/ps/t1.md'), '# t1\n\nAS-01: the service calls `Evidence.recordFailure`. It uses AS-02 of another ticket.\n');
  writeFileSync(join(worktree, 'docs/plans/ps/t1.md'), readFileSync(join(root, 'docs/plans/ps/t1.md'), 'utf8'));
  writeFileSync(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ tickets: [{ id: 't1', application_services: ['AS-01'] }] }));
  writeFileSync(join(worktree, 'src/Evidence.java'), 'class Evidence { void recordFailure() {} }\n');
  const result = await ticketStopCheck({ root, executionId: 'exec-1', directory, result: line([{ item: 'as:AS-01', state: 'done', files: ['src/Evidence.java'] }]) });
  assert.equal(result, null, JSON.stringify(result));
});
