import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { knownBaselineFailures, runOnBase } from '../.harness/src/workflow/baseline-tests.mjs';

test('a test command is run in a clean checkout of HEAD, and only a failure there is recorded for that HEAD', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 't@e'); git('config', 'user.name', 't');
  writeFileSync(join(root, '.gitignore'), '.io/\n');
  writeFileSync(join(root, 'check.sh'), 'grep -q fixed state.txt\n');
  writeFileSync(join(root, 'state.txt'), 'broken\n');
  git('add', '.'); git('commit', '-qm', 'base');
  // The run's own change fixes it in the workspace; the clean checkout of HEAD still fails.
  writeFileSync(join(root, 'state.txt'), 'fixed\n');
  const failed = runOnBase({ root, command: 'sh  check.sh' });
  assert.equal(failed.outcome, 'failed');
  assert.deepEqual(knownBaselineFailures(root).map((entry) => entry.command), ['sh check.sh']);
  assert.equal(existsSync(join(root, '.io/tmp/baseline')) && readdirSync(join(root, '.io/tmp/baseline')).length, 0, 'the checkout is removed');
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1);
  assert.equal(runOnBase({ root, command: 'no-such-program-xyz' }).outcome, 'not_runnable');
  assert.equal(knownBaselineFailures(root).length, 1, 'a command that could not start is not recorded');
  git('commit', '-qam', 'fix');
  assert.deepEqual(knownBaselineFailures(root), [], 'a new HEAD may have changed it');
  assert.equal(runOnBase({ root, command: 'sh check.sh' }).outcome, 'passed');
  const cli = spawnSync(process.execPath, [new URL('../.harness/scripts/harness-baseline-test.mjs', import.meta.url).pathname, '--root', root, '--command', 'sh check.sh'], { encoding: 'utf8' });
  assert.match(JSON.parse(cli.stdout).meaning, /passes at HEAD/);
});
