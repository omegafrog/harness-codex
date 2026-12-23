import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HARNESS = join(import.meta.dirname, '../.harness/scripts/harness.mjs');

// A malformed reply call must say what to fix; "run next again" would only repeat the same ask.
test('reply with --text and --revise-text returns the reason and the corrected reply command', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reply-call-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const run = spawnSync(process.execPath, [HARNESS, 'reply', '--text', 'x', '--revise-text', 'x', '--revise-stage', 'interface'], { cwd: root, encoding: 'utf8' });
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.kind, 'recover');
  assert.match(out.reason, /--text and --revise-text were both passed/);
  assert.match(out.next, /harness\.mjs reply --revise-text <words> --revise-stage <stage>/);
});

test('a reply without the required intent returns the reason and the reply command, not only "ask the user"', async (t) => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'reply-intent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'tactical-code', status: 'blocked', code: 'E2E_BLOCKED', choices: ['retry', 'stop'] }));
  const run = spawnSync(process.execPath, [HARNESS, 'reply', '--text', '다시 시도'], { cwd: root, encoding: 'utf8' });
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.kind, 'recover');
  assert.match(out.reason || '', /--intent run, retry, fix \(only after an E2E block\) or stop/);
  assert.match(out.next, /harness\.mjs reply --text .*--intent <run\|retry\|fix\|stop>/);
});
