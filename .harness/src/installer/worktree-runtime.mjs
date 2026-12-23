import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readHarnessLock } from './lock.mjs';
import { HARNESS_LOCK_PATH } from './config-location.mjs';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { protectLocalInstallArtifacts } from './local-exclude.mjs';
import { retireProjectHooks } from './orchestrator-hook.mjs';

// Linked worktrees inherit tracked application files, not ignored installed assets.
export async function provisionWorktreeRuntime(sourceRoot, targetRoot) {
  const lockPath = HARNESS_LOCK_PATH;
  let lock;
  try { lock = await readHarnessLock(join(sourceRoot, lockPath)); }
  catch (error) { if (error.code !== 'ENOENT' && error.cause?.code !== 'ENOENT') throw error; }
  const copy = async (path, expected = null) => {
    await assertWorkspaceTarget(targetRoot, path);
    const source = join(sourceRoot, path), target = join(targetRoot, path);
    try {
      const existing = await lstat(target);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error(`Unsafe worktree asset: ${path}`);
      // Branch-owned files and settings take precedence over the original workspace.
      return;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await assertWorkspaceTarget(sourceRoot, path);
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Unsafe installed Harness asset: ${path}`);
    const content = await readFile(source);
    if (expected && createHash('sha256').update(content).digest('hex') !== expected) throw new Error(`Installed Harness asset drift: ${path}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx', mode: info.mode & 0o777 });
  };
  if (lock) {
    await protectLocalInstallArtifacts(targetRoot, sourceRoot);
    for (const [path, entry] of Object.entries(lock.files)) await copy(path, entry.installed_sha256);
    await copy(lockPath);
  }
  for (const path of ['.harness/harness.yaml', '.harness/context-budget.json', '.harness/agents/EXEC.md', '.harness/agents/execution.json', '.harness/agents/implementation-guidance.md', '.harness/agents/testing-guidance.md']) {
    try { await copy(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (lock) {
    await retireProjectHooks(targetRoot);
    await (await import('./update.mjs')).syncInstalledClaudeHook(targetRoot);
  }
}

const GUIDANCE_FILES = ['.harness/agents/implementation-guidance.md', '.harness/agents/testing-guidance.md'];
const gitOut = (cwd, ...args) => new Promise((resolve, reject) => execFile('git', args, { cwd }, (e, out) => (e ? reject(e) : resolve(out.trim()))));
// Linked worktrees do not receive gitignored project guidance; copy it from the primary checkout, never overwriting.
export async function restoreWorktreeGuidance(root) {
  const restored = [];
  let primary;
  try {
    const common = await gitOut(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const gitDir = await gitOut(root, 'rev-parse', '--path-format=absolute', '--git-dir');
    if (common === gitDir) return restored;
    primary = dirname(common);
  } catch { return restored; }
  for (const rel of GUIDANCE_FILES) {
    try {
      const target = join(root, rel);
      if (await lstat(target).then(() => true, () => false)) continue;
      const source = join(primary, rel);
      if (!(await lstat(source)).isFile()) continue;
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
      restored.push(rel);
    } catch (error) { if (!['ENOENT', 'EEXIST'].includes(error?.code)) throw error; }
  }
  return restored;
}
