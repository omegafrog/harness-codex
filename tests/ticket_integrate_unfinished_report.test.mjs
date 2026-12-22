import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureTicketWorktrees, integrateTicketWorktree } from '../.harness/src/workflow/ticket-batch.mjs';

async function run(t, reports) {
  const root = await mkdtemp(join(tmpdir(), 'integrate-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const put = async (path, content) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); };
  git('init', '-q'); git('config', 'user.email', 'a@b'); git('config', 'user.name', 'a');
  await put('.gitignore', '.io/\n'); await put('src/api.txt', 'base\n');
  git('add', '-A'); git('commit', '-qm', 'base');
  await put('.io/set-1/tactical-code/run-1/input.json', JSON.stringify({ context: { plan_ids: ['a'] } }));
  const paths = ensureTicketWorktrees(root, 'run-1', ['a'], 'set-1');
  await writeFile(join(paths.a, 'src/api.txt'), 'finished\n');
  await put('.io/runtime/executions/run-1/subagents.jsonl', reports.map((line) => JSON.stringify({ event: 'SubagentStop', agent_id: 'x', agent_type: 'ticket_implementer', result: `done\n${JSON.stringify(line)}` })).join('\n'));
  return { paths, result: integrateTicketWorktree(root, paths.a) };
}

const done = { ticket: 'a', ticket_progress: [{ item: 'i1', state: 'done' }], prerequisite_gaps: [] };

test('a remaining item keeps the worktree', async (t) => {
  const { paths, result } = await run(t, [{ ...done, ticket_progress: [{ item: 'i1', state: 'done' }, { item: 'i2', state: 'remaining' }] }]);
  assert.equal(result.status, 'unfinished');
  assert.deepEqual(result.remaining, ['i2']);
  assert.ok(existsSync(paths.a));
});

test('a prerequisite gap keeps the worktree', async (t) => {
  const gaps = [{ owner_ticket: 'b', gap: 'x' }];
  const { paths, result } = await run(t, [{ ...done, prerequisite_gaps: gaps }]);
  assert.equal(result.status, 'unfinished');
  assert.deepEqual(result.prerequisite_gaps, gaps);
  assert.ok(existsSync(paths.a));
});

test('only the last report counts; all done integrates', async (t) => {
  const { result } = await run(t, [{ ...done, ticket_progress: [{ item: 'i1', state: 'remaining' }] }, done]);
  assert.equal(result.status, 'integrated');
});
