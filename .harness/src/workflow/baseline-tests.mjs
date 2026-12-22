// A test that already fails at HEAD, without the changes of this run, is no reason for the run to fail. Workers used to
// decide that themselves: one stopped a whole run on such a test, the next investigated it again. Harness runs the
// command itself in a clean checkout of HEAD and records what happened there, so the claim needs no trust and the next
// worker is told at once.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const LIMIT = 12;
const recordPath = (root) => join(root, '.io/runtime/baseline-tests.json');
const plain = (command) => String(command ?? '').trim().replace(/\s+/g, ' ');
const head = (root) => execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

function records(root) {
  try { const list = JSON.parse(readFileSync(recordPath(root), 'utf8')); return Array.isArray(list) ? list : []; } catch { return []; }
}

// Failures recorded at the current HEAD only: a new commit may have fixed or changed them.
export function knownBaselineFailures(root) {
  let at;
  try { at = head(root); } catch { return []; }
  return records(root).filter((entry) => entry?.head === at && entry.outcome === 'failed');
}

// Runs the command from the root of a detached checkout of HEAD. outcome: passed, failed, or not_runnable when the
// shell could not start the program (exit 126/127), which says nothing about the test.
export function runOnBase({ root, command, timeoutMs = 30 * 60 * 1000 }) {
  const text = plain(command);
  if (!text) throw new Error('--command is empty');
  const at = head(root);
  const dir = join(root, '.io/tmp/baseline', `${at.slice(0, 12)}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}`);
  if (existsSync(dir)) execFileSync('git', ['-C', root, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync('git', ['-C', root, 'worktree', 'add', '--quiet', '--detach', dir, at], { stdio: 'ignore' });
  let run;
  try {
    run = spawnSync('sh', ['-c', text], { cwd: dir, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  } finally {
    try { execFileSync('git', ['-C', root, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' }); } catch { rmSync(dir, { recursive: true, force: true }); }
  }
  const exit = run.status;
  const outcome = run.error || exit === 126 || exit === 127 ? 'not_runnable' : exit === 0 ? 'passed' : 'failed';
  const tail = `${run.stdout || ''}${run.stderr || ''}${run.error ? `\n${run.error.message}` : ''}`.split('\n').filter(Boolean).slice(-40).join('\n');
  const entry = { command: text, head: at, outcome, exit, at: new Date().toISOString(), tail: tail.slice(-4000) };
  if (outcome !== 'not_runnable') {
    const next = [entry, ...records(root).filter((item) => !(item?.head === at && item.command === text))].slice(0, LIMIT);
    const target = recordPath(root), temporary = `${target}.${process.pid}.tmp`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, target);
  }
  return entry;
}
