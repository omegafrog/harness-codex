import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyIoClean, planIoClean } from '../.harness/src/maintenance/io-clean.mjs';

const old = new Date(Date.now() - 30 * 86_400_000);
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'io-clean-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const outside = mkdtempSync(join(tmpdir(), 'io-outside-'));
  writeFileSync(join(outside, 'keep.txt'), 'x');
  for (const name of ['stale', 'runtime', 'live', 'fresh']) { mkdirSync(join(root, '.io', name), { recursive: true }); writeFileSync(join(root, '.io', name, 'f'), 'data'); }
  symlinkSync(outside, join(root, '.io', 'escape'));
  writeFileSync(join(root, '.io', 'worktree.json'), JSON.stringify({ workspace: join(root, '.io', 'live', 'ws') }));
  for (const name of ['stale', 'runtime', 'live', 'escape']) utimesSync(join(root, '.io', name), old, old);
  return { root, outside };
}

test('dry run selects only old unprotected entries and apply deletes just those', () => {
  const { root, outside } = setup();
  try {
    const plan = planIoClean({ root });
    assert.deepEqual(plan.candidates.map((c) => c.name), ['stale']);
    assert.equal(plan.total_bytes, 4);
    assert.ok(plan.skipped.some((s) => s.name === 'escape' && s.reason === 'symlink-escapes-io'));
    assert.ok(existsSync(join(root, '.io', 'stale')));
    assert.deepEqual(applyIoClean(plan), ['stale']);
    assert.ok(!existsSync(join(root, '.io', 'stale')));
    for (const kept of ['runtime', 'live', 'fresh', 'escape']) assert.ok(existsSync(join(root, '.io', kept)), kept);
    assert.ok(existsSync(join(outside, 'keep.txt')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('symlink inside io is deleted without touching its target', () => {
  const { root, outside } = setup();
  try {
    mkdirSync(join(root, '.io', 'target'));
    symlinkSync(join(root, '.io', 'target'), join(root, '.io', 'link'));
    execFileSync('node', ['-e', `require('fs').lutimesSync(${JSON.stringify(join(root, '.io', 'link'))}, new Date(${old.getTime()}), new Date(${old.getTime()}))`]);
    const plan = planIoClean({ root });
    assert.ok(plan.candidates.some((c) => c.name === 'link'));
    applyIoClean(plan);
    assert.ok(existsSync(join(root, '.io', 'target')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
