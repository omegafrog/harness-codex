import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { designChangeNote } from '../.harness/src/workflow/design-change-scope.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'dcs-'));
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'docs/specs/ps'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans/ps'), { recursive: true });
  writeFileSync(join(dir, 'docs/specs/ps/tactical-design.md'), '# Title\n\n## Alpha\n\n| AS-1 | old |\n\n## Beta\n\ntext\n');
  writeFileSync(join(dir, 'docs/plans/ps/p.md'), 'one\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}

test('lists changed section and id only', async () => {
  const { dir, base } = repo();
  writeFileSync(join(dir, 'docs/specs/ps/tactical-design.md'), '# Title\n\n## Alpha\n\n| AS-1 | new |\n\n## Beta\n\ntext\n');
  git(dir, 'commit', '-qam', 'b');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /## Alpha/);
  assert.match(note, /AS-1/);
  assert.doesNotMatch(note, /Beta/);
});
test('no change, invalid sha, non-git dir', async () => {
  const { dir, base } = repo();
  assert.equal(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), '');
  assert.equal(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: 'xyz' }), '');
  assert.equal(await designChangeNote({ root: mkdtempSync(join(tmpdir(), 'dcs-n-')), planSetId: 'ps', sinceSha: base }), '');
});
test('docs/plans changes are ignored', async () => {
  const { dir, base } = repo();
  writeFileSync(join(dir, 'docs/plans/ps/p.md'), 'two AS-9\n');
  git(dir, 'commit', '-qam', 'c');
  assert.equal(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), '');
});
