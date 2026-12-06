import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MANAGED_BLOCK = /^# BEGIN Harness-generated project artifacts\n[\s\S]*?# END Harness-generated project artifacts\n$/;

// True when .gitignore holds only the installer-managed block (installer created it).
export function gitignoreIsOnlyManagedBlock(root) {
  try { return MANAGED_BLOCK.test(readFileSync(join(root, '.gitignore'), 'utf8')); } catch { return false; }
}

// `git status` output without the `?? .gitignore` line the installer's managed block creates when the project had none.
export function statusWithoutManagedGitignore(root, ...args) {
  const out = execFileSync('git', ['-C', root, 'status', '--short', ...(args.length ? args : ['--untracked-files=all'])], { encoding: 'utf8' });
  if (!gitignoreIsOnlyManagedBlock(root)) return out;
  return out.split('\n').filter((line) => line && line !== '?? .gitignore').map((line) => `${line}\n`).join('');
}
