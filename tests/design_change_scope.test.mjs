import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outsideTacticalDesign, requirementsOnlyInput } from '../.harness/src/workflow/requirements-review.mjs';
import { designChangeNote, refreshChangeNote } from '../.harness/src/workflow/design-change-scope.mjs';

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
  assert.match(note, /sections \[## Retired\]; ids \[AS-2\]/);
  assert.doesNotMatch(note, /## Retained/);
});

test('one hunk can cover multiple sections on both sides, including renamed headings', async () => {
  const { dir, base } = repo('## Old Alpha\nold alpha\n## Old Beta\nold beta\n');
  writeFileSync(join(dir, spec), '## New Alpha\nnew alpha\n## New Beta\nnew beta\n');
  git(dir, 'commit', '-qam', 'modify two sections');
  assert.equal(git(dir, 'diff', '--unified=0', base, 'HEAD').split('\n').filter((line) => line.startsWith('@@')).length, 1);
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /## Old Alpha; ## Old Beta; ## New Alpha; ## New Beta/);
});

test('whole-document deletion retains previous sections and ids', async () => {
  const { dir, base } = repo('## Alpha\nAS-1\n## Beta\nAS-2\n');
  rmSync(join(dir, spec));
  git(dir, 'commit', '-qam', 'delete document');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /tactical-design\.md \(deleted\): sections \[## Alpha; ## Beta\]; ids \[AS-1, AS-2\]/);
});

test('content before any heading is reported as the preamble', async () => {
  const { dir, base } = repo('old preamble\n# Title\n');
  writeFileSync(join(dir, spec), 'new preamble\n# Title\n');
  git(dir, 'commit', '-qam', 'change preamble');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /\(preamble\)/);
  assert.doesNotMatch(note, fallback);
});

test('a large heading is clipped and the note stays small', async () => {
  const { dir, base } = repo(`## ${'한'.repeat(600)}\nold\n`);
  writeFileSync(join(dir, spec), `## ${'글'.repeat(600)}\nnew\n`);
  git(dir, 'commit', '-qam', 'change large heading');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.doesNotMatch(note, fallback);
  assert.ok(Buffer.byteLength(note) <= 4000);
});

test('headings inside a fence do not introduce a section; a change inside a mermaid fence maps to the enclosing section', async () => {
  const { dir, base } = repo('## Real\n```mermaid\n## Fake\nold\n```\n');
  writeFileSync(join(dir, spec), '## Real\n```mermaid\n## Fake\nnew\n```\n');
  git(dir, 'commit', '-qam', 'change example');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /sections \[## Real\]/);
  assert.doesNotMatch(note, /## Fake\]|; ## Fake/);
});

test('repeated ### headings under different ## keep their path and never fall back', async () => {
  const doc = (v) => `## A\n### Application Service\n${v}\n## B\n### Application Service\nsame\n`;
  const { dir, base } = repo(doc('old'));
  writeFileSync(join(dir, spec), doc('new'));
  git(dir, 'commit', '-qam', 'change one');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /## A > ### Application Service/);
  assert.doesNotMatch(note, /## B/);
});

test('non-Markdown files are one (file) section', async () => {
  const { dir, base } = repo();
  writeFileSync(join(dir, 'docs/specs/ps/a.puml'), '@startuml\nAS-7 -> b\n@enduml\n');
  writeFileSync(join(dir, 'docs/specs/ps/b.json'), '{"a":1}\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'files');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /a\.puml \(added\): sections \[\(file\)\]; ids \[AS-7\]/);
  assert.match(note, /b\.json \(added\)/);
});

test('more than 20 sections: capped in the note, complete in the delta file, mode 0600', async () => {
  const doc = (v) => Array.from({ length: 30 }, (_, i) => `## S${i}\nAS-${i + 1} ${v}\n`).join('');
  const { dir, base } = repo(doc('old'));
  writeFileSync(join(dir, spec), doc('new'));
  git(dir, 'commit', '-qam', 'change all');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, executionId: 'x-1' });
  assert.ok(Buffer.byteLength(note) <= 4000);
  assert.match(note, /\+\d+ more in the delta file/);
  const path = join(dir, '.io/runtime/executions/x-1/upstream-delta.md');
  assert.ok(note.includes(path));
  const delta = readFileSync(path, 'utf8');
  assert.match(delta, /Section: ## S29\n- AS-30 old\n\+ AS-30 new/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('the delta file holds every changed section, however large', async () => {
  const big = (v) => `## One\n${`${v} line\n`.repeat(30000)}## Two\n${v}\n`;
  const { dir, base } = repo(big('old'));
  writeFileSync(join(dir, spec), big('new'));
  git(dir, 'commit', '-qam', 'big');
  await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, executionId: 'x-2' });
  const delta = readFileSync(join(dir, '.io/runtime/executions/x-2/upstream-delta.md'), 'utf8');
  assert.equal(delta.match(/^\+ new line$/gm).length, 30000);
  assert.match(delta, /Section: ## Two\n- old\n\+ new/);
  assert.doesNotMatch(delta, /not shown/);
});

test('a long table row with one changed cell is one ~ line with only that change', async () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const row = (v) => `| AS-9 | ${filler(60)} | ${filler(30)} ${v} ${filler(30)} | ${filler(40)} |`;
  const doc = (v) => `## Sec\n${row(v)}\n| short | old |\n`.replace('| old |', `| ${v} |`) + `${v === 'old' ? 'gone line' : 'new line'}\n`;
  const { dir, base } = repo(doc('old'));
  writeFileSync(join(dir, spec), doc('new'));
  git(dir, 'commit', '-qam', 'cell');
  await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, executionId: 'x-3' });
  const delta = readFileSync(join(dir, '.io/runtime/executions/x-3/upstream-delta.md'), 'utf8');
  const line = delta.split('\n').find((l) => l.startsWith('~ '));
  assert.ok(line.startsWith('~ AS-9: c3: '));
  assert.match(line, /\[-old-\] \{\+new\+\}/);
  assert.ok(line.length < 200);
  assert.ok(!delta.includes('word10 word11'));
  assert.match(delta, /- \| short \| old \|/);
  assert.match(delta, /\+ \| short \| new \|/);
  assert.match(delta, /- gone line/);
  assert.match(delta, /\+ new line/);
  assert.match(delta, /"~ <row key>: "/);
});

test('the review record of requirements is no change for a later stage; the requirements themselves are', async () => {
  const { dir, base } = repo(), spec = (name, text) => writeFileSync(join(dir, 'docs/specs/ps', name), text);
  spec('requirements-review.md', '# 검토\n\n| INV-01 | 사용자 결정 |\n'); spec('requirements.json', '{"a":"INV-01"}\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'b');
  assert.equal(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base }), '');
  assert.match(await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, stageId: 'to-ticket' }), /requirements\.json/);
  spec('requirements.md', '# 명세\n\n##### INV-01 마감\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'c');
  const note = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(note, /requirements\.md/);
  assert.doesNotMatch(note, /requirements-review|requirements\.json/);
});
test('only requirements gets its review record; tactical design reads no requirements.json either', () => {
  const at = (name, stage) => requirementsOnlyInput(`docs/specs/ps/${name}`, stage);
  assert.deepEqual(['requirements', 'tactical-design', 'interface', 'to-ticket'].map((stage) => at('requirements-review.md', stage)), [false, true, true, true]);
  assert.deepEqual(['requirements', 'tactical-design', 'to-ticket'].map((stage) => at('requirements.json', stage)), [false, true, false]);
  assert.equal(at('requirements.md', 'tactical-design'), false);
});

test('a retried run gets one change note of its own instead of those of the cancelled attempts', async () => {
  const { dir, base } = repo();
  writeFileSync(join(dir, spec), '# Title\n\n## Alpha\n\n| AS-1 | new |\n');
  git(dir, 'commit', '-qam', 'b');
  const at = (executionId) => designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, executionId });
  const carried = ['Upstream changed.', await at('run-1'), 'Unresolved earlier feedback.', await at('run-2'), 'The user asked to retry.'].join('\n\n');
  const fresh = await refreshChangeNote(carried, { root: dir, planSetId: 'ps', executionId: 'run-3', stageId: 'tactical-design' });
  assert.deepEqual(fresh.match(/run-\d/g), ['run-3']);
  for (const part of ['Upstream changed.', 'Unresolved earlier feedback.', 'The user asked to retry.']) assert.ok(fresh.includes(part), part);
  const own = await at('run-3');
  assert.equal(await refreshChangeNote(own, { root: dir, planSetId: 'ps', executionId: 'run-3' }), own);
  assert.equal(await refreshChangeNote('no note', { root: dir, planSetId: 'ps', executionId: 'run-3' }), 'no note');
});

test('tactical design is told of no later-stage document, activity copy or drawing; interface still is', async () => {
  const { dir, base } = repo();
  const paths = ['docs/implementation/ps/api.md', 'docs/specs/ps/biz/BIZ-01.md', 'docs/specs/ps/diagrams/events/SD-01.events.svg'];
  for (const path of [...paths, 'docs/specs/ps/requirements.md']) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), '# A\n\n## B\n\nnew\n'); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'b');
  const design = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base });
  assert.match(design, /requirements\.md/);
  const later = await designChangeNote({ root: dir, planSetId: 'ps', sinceSha: base, stageId: 'interface' });
  for (const path of paths) {
    assert.ok(!design.includes(path), path);
    assert.ok(later.includes(path), path);
    assert.deepEqual([outsideTacticalDesign(path, 'tactical-design'), outsideTacticalDesign(path, 'interface')], [true, false]);
  }
  const { stageWorkspace } = await import('../.harness/src/workflow/stage-workspace.mjs');
  const listed = async (stageId) => JSON.stringify((await stageWorkspace(dir, 'ps', { stageId })).documents);
  assert.doesNotMatch(await listed('tactical-design'), /docs\/implementation/);
  assert.match(await listed('interface'), /docs\/implementation\/ps\/api\.md/);
});
