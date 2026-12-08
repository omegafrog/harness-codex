import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HARNESS_LOCK_PATH } from './config-location.mjs';

const execFileAsync = promisify(execFile);
const canonical = async (path) => realpath(path).catch(() => resolve(path));
const readJson = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };

// The first `git worktree list` entry is the primary checkout; linked workflow worktrees carry `.io/worktree.json`.
export async function harnessWorktrees(root) {
  let stdout;
  try { ({ stdout } = await execFileAsync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })); }
  catch { return null; }
  const paths = await Promise.all([...stdout.matchAll(/^worktree (.+)$/gm)].map((match) => canonical(match[1])));
  if (!paths.length) return null;
  const [primary, ...others] = paths;
  const linked = [];
  for (const path of others) {
    const record = await readJson(join(path, '.io/worktree.json'));
    if (record) linked.push({ path, record });
  }
  return { primary, linked, self: await canonical(root) };
}

export const readInstalledLock = (root) => readJson(join(root, HARNESS_LOCK_PATH));

// Two installations match when they track the same files at the same upstream hashes.
export function lockDifference(expected, actual) {
  if (!expected?.files) return [];
  if (!actual?.files) return ['harness-lock.json'];
  const paths = new Set([...Object.keys(expected.files), ...Object.keys(actual.files)]);
  return [...paths].filter((path) => expected.files[path]?.upstream_sha256 !== actual.files[path]?.upstream_sha256).sort();
}
