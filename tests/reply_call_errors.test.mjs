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
