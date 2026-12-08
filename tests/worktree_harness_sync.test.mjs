import test from 'node:test';
import assert from 'node:assert/strict';
import { statusWithoutManagedGitignore } from './support/git-status.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { provisionWorktreeRuntime } from '../.harness/src/installer/worktree-runtime.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const FILE = '.harness/src/workflow/stage-documents.mjs';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function consumerWithWorktree(state = 'active') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'harness-wt-sync-')));
  const root = join(base, 'primary'), wt = join(base, 'linked');
  await mkdir(root);
  git(root, 'init', '-q');
  await writeFile(join(root, 'README.md'), 'app\n');
  git(root, 'add', 'README.md');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true, provider: 'codex' });
  git(root, 'worktree', 'add', '-q', '-b', 'wf', wt);
  await provisionWorktreeRuntime(root, wt);
  await mkdir(join(wt, '.io'), { recursive: true });
  await writeFile(join(wt, '.io/worktree.json'), JSON.stringify({ schema_version: 1, workspace: wt, source_workspace: root, state }));
  return { base, root, wt };
}

// Simulate a worktree provisioned from an older Harness release.
async function makeStale(wt) {
  const old = '// old harness\n';
  await writeFile(join(wt, FILE), old);
  const lockPath = join(wt, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  lock.files[FILE] = { ...lock.files[FILE], installed_sha256: sha(old), upstream_sha256: sha(old) };
  await writeFile(lockPath, JSON.stringify(lock, null, 2));
}

const update = (root) => spawnSync(process.execPath, [join(sourceRoot, 'bin/harness-install.mjs'), 'update', '--project', root, '--no-backup'], { encoding: 'utf8' });

test('Doctor flags a stale linked worktree from the primary and inside it; update on the primary refreshes it', async () => {
  const { base, root, wt } = await consumerWithWorktree();
  try {
    assert.equal((await runDoctor({ root })).diagnostics.some((d) => d.code === 'worktree_harness_stale'), false);
    await makeStale(wt);
    const fromPrimary = (await runDoctor({ root })).diagnostics.filter((d) => d.code === 'worktree_harness_stale');
    assert.equal(fromPrimary.length, 1);
    assert.equal(fromPrimary[0].path, wt);
    assert.equal(fromPrimary[0].severity, 'error');
    assert.ok((await runDoctor({ root: wt })).diagnostics.some((d) => d.code === 'worktree_harness_stale'));

    const result = update(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Harness update complete for linked worktree: ${wt}`));
    assert.equal(await readFile(join(wt, FILE), 'utf8'), await readFile(join(sourceRoot, FILE), 'utf8'));
    assert.equal(JSON.parse(await readFile(join(wt, '.io/worktree.json'), 'utf8')).state, 'active');
    assert.equal(statusWithoutManagedGitignore(wt), '');
    assert.equal((await runDoctor({ root })).diagnostics.some((d) => d.code === 'worktree_harness_stale'), false);
    assert.equal((await runDoctor({ root: wt })).diagnostics.some((d) => d.code === 'worktree_harness_stale'), false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('update skips a linked worktree that is not active and says so', async () => {
  const { base, root, wt } = await consumerWithWorktree('closing');
  try {
    await makeStale(wt);
    const result = update(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Skipped linked worktree .*worktree state is closing, not active/);
    assert.equal(await readFile(join(wt, FILE), 'utf8'), '// old harness\n');
  } finally { await rm(base, { recursive: true, force: true }); }
});
