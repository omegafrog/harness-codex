import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { designChangeNote } from '../.harness/src/workflow/design-change-scope.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
const spec = 'docs/specs/ps/tactical-design.md';
const fallback = /scope is incomplete.*Re-read all relevant upstream documents/s;

function repo(content = '# Title\n\n## Alpha\n\n| AS-1 | old |\n\n## Beta\n\ntext\n') {
  const dir = mkdtempSync(join(tmpdir(), 'dcs-'));
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'docs/specs/ps'), { recursive: true });
  mkdirSync(join(dir, 'docs/plans/ps'), { recursive: true });
  writeFileSync(join(dir, spec), content);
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
  assert.match(await designChangeNote({ root: mkdtempSync(join(tmpdir(), 'dcs-n-')), planSetId: 'ps', sinceSha: base }), fallback);
});
test('docs/plans changes are ignored', async () => {
  const { dir, base } = repo();
  writeFileSync(join(dir, 'docs/plans/ps/p.md'), 'two AS-9\n');
  git(dir, 'commit', '-qam', 'c');
  assert.equal(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), '');
});

test('a deleted section is reported from the old file, not mapped to a surviving section', async () => {
  const { dir, base } = repo('## Retained\nAS-1\n## Retired\nAS-2\n');
  writeFileSync(join(dir, spec), '## Retained\nAS-1\n');
  git(dir, 'commit', '-qam', 'delete section');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /before sections \[## Retired\]; after sections \[\]; ids \[AS-2\]/);
  assert.doesNotMatch(note, /## Retained/);
});

test('one hunk can cover multiple sections on both sides, including renamed headings', async () => {
  const { dir, base } = repo('## Old Alpha\nold alpha\n## Old Beta\nold beta\n');
  writeFileSync(join(dir, spec), '## New Alpha\nnew alpha\n## New Beta\nnew beta\n');
  git(dir, 'commit', '-qam', 'modify two sections');
  assert.equal(git(dir, 'diff', '--unified=0', base, 'HEAD').split('\n').filter((line) => line.startsWith('@@')).length, 1);
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /before sections \[## Old Alpha, ## Old Beta\]; after sections \[## New Alpha, ## New Beta\]/);
});

test('whole-document deletion retains previous sections and ids', async () => {
  const { dir, base } = repo('## Alpha\nAS-1\n## Beta\nAS-2\n');
  rmSync(join(dir, spec));
  git(dir, 'commit', '-qam', 'delete document');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /tactical-design\.md \(deleted\): before sections \[## Alpha, ## Beta\]; after sections \[\]; ids \[AS-1, AS-2\]/);
});

test('content before any heading falls back to full reading', async () => {
  const { dir, base } = repo('old preamble\n# Title\n');
  writeFileSync(join(dir, spec), 'new preamble\n# Title\n');
  git(dir, 'commit', '-qam', 'change preamble');
  assert.match(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), fallback);
});

test('a large UTF-8 note falls back without truncating the instruction', async () => {
  const { dir, base } = repo(`## ${'한'.repeat(600)}\nold\n`);
  writeFileSync(join(dir, spec), `## ${'글'.repeat(600)}\nnew\n`);
  git(dir, 'commit', '-qam', 'change large heading');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, fallback);
  assert.doesNotMatch(note, /before sections/);
  assert.ok(Buffer.byteLength(note) <= 3000);
});

test('fenced markdown headings do not introduce a section', async () => {
  const { dir, base } = repo('## Real\n~~~md\n## Fake\nold\n~~~\n');
  writeFileSync(join(dir, spec), '## Real\n~~~md\n## Fake\nnew\n~~~\n');
  git(dir, 'commit', '-qam', 'change example');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /before sections \[## Real\]; after sections \[## Real\]/);
  assert.doesNotMatch(note, /## Fake/);
});

test('duplicate headings require a full read because the heading name is ambiguous', async () => {
  const { dir, base } = repo('## Repeated\nold\n## Repeated\nunchanged\n');
  writeFileSync(join(dir, spec), '## Repeated\nnew\n## Repeated\nunchanged\n');
  git(dir, 'commit', '-qam', 'change ambiguous heading');
  assert.match(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), fallback);
});
