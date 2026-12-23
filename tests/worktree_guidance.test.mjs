import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreWorktreeGuidance } from '../.harness/src/installer/worktree-runtime.mjs';
import { environmentRetry } from '../.harness/src/workflow/stage-cli.mjs';

test('restoreWorktreeGuidance copies missing guidance into a linked worktree only', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wt-guid-')));
  const main = join(base, 'main'), wt = join(base, 'wt');
  await mkdir(main);
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
  git(main, 'init', '-q'); git(main, 'config', 'user.email', 'a@b'); git(main, 'config', 'user.name', 'a');
  await writeFile(join(main, 'f'), 'x'); git(main, 'add', '-A'); git(main, 'commit', '-qm', 'x');
  await mkdir(join(main, '.harness/agents'), { recursive: true });
  await writeFile(join(main, '.harness/agents/testing-guidance.md'), 'T');
  await writeFile(join(main, '.harness/agents/implementation-guidance.md'), 'I');
  git(main, 'worktree', 'add', '-q', wt);
  assert.deepEqual(await restoreWorktreeGuidance(main), []);
  await mkdir(join(wt, '.harness/agents'), { recursive: true });
  await writeFile(join(wt, '.harness/agents/implementation-guidance.md'), 'KEEP');
  assert.deepEqual(await restoreWorktreeGuidance(wt), ['.harness/agents/testing-guidance.md']);
  assert.equal(await readFile(join(wt, '.harness/agents/testing-guidance.md'), 'utf8'), 'T');
  assert.equal(await readFile(join(wt, '.harness/agents/implementation-guidance.md'), 'utf8'), 'KEEP');
  assert.deepEqual(await restoreWorktreeGuidance(wt), []);
});

test('environmentRetry sends a blocked e2e-test back to next, not a direct launch', () => {
  const out = environmentRetry('e2e-test', { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' });
  assert.deepEqual(out.steps, ['node .harness/scripts/harness.mjs next']);
  assert.match(out.why, /runner owns/);
  assert.match(environmentRetry('other', { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' }).steps[0], /launch/);
});
