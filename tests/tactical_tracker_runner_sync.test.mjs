import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncTicketsCompleted, syncTicketsInProgress } from '../.harness/src/workflow/tactical-tracker-sync.mjs';
import { commitStageRequest } from '../.harness/src/workflow/stage-commit.mjs';

const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' });
async function fixture(mode) {
  const root = await mkdtemp(join(tmpdir(), 'runner-sync-'));
  git(root, 'init', '-q', '-b', 'main');
  await mkdir(join(root, '.harness'), { recursive: true });
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await writeFile(join(root, '.harness/harness.yaml'), mode === 'local'
    ? 'tracker:\n  mode: local-markdown\n'
    : 'tracker:\n  mode: github\n  github:\n    repository: o/r\n    project: 1\n');
  await writeFile(join(root, 'docs/plans/ps/a.md'), '---\nstatus: planned\n---\n# a\n');
  await writeFile(join(root, 'src.txt'), '1\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  return root;
}

test('dispatch leaves local-markdown tickets untouched so the root worktree stays clean', async () => {
  const root = await fixture('local');
  try {
    assert.deepEqual(await syncTicketsInProgress({ root, planSetId: 'ps', planIds: ['a'] }), []);
    assert.equal(git(root, 'status', '--porcelain').trim(), '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a tracker failure at dispatch does not throw and is recorded', async () => {
  const root = await fixture('github');
  try {
    const problems = await syncTicketsInProgress({ root, planSetId: 'ps', planIds: ['a'], run: async () => { throw new Error('gh down'); } });
    assert.equal(problems.length, 1);
    assert.equal(problems[0].plan_id, 'a');
    assert.match(problems[0].reason, /gh down|read_failed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('finish marks a local ticket completed and the same commit carries the file', async () => {
  const root = await fixture('local');
  try {
    await writeFile(join(root, 'src.txt'), '2\n');
    const done = await syncTicketsCompleted({ root, planSetId: 'ps', planIds: ['a'], local: true });
    assert.deepEqual(done, { problems: [], paths: ['docs/plans/ps/a.md'] });
    assert.match(await readFile(join(root, 'docs/plans/ps/a.md'), 'utf8'), /status: completed/);
    const rawPath = join(root, 'raw.json');
    await writeFile(rawPath, JSON.stringify({ result: { commit_request: { message: 'tactical-code: ps/a', paths: ['src.txt'] } } }));
    await commitStageRequest({ root, rawPath, extraPaths: done.paths });
    assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['docs/plans/ps/a.md', 'src.txt']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a tracker failure at finish is returned as a problem and does not throw', async () => {
  const root = await fixture('github');
  try {
    const done = await syncTicketsCompleted({ root, planSetId: 'ps', planIds: ['a'], local: false, run: async () => { throw new Error('gh down'); } });
    assert.equal(done.problems.length, 1);
    assert.deepEqual(done.paths, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
