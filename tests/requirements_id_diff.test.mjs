import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requirementIdDigests, diffRequirementIds, recordRequirementIds, readRequirementIdDiff, readStampedRequirementIdDiff, captureRequirementInputScope } from '../.harness/src/workflow/requirements-id-diff.mjs';
import { sessionOutputPath } from '../.harness/src/workflow/session-output.mjs';
import { unreadRequirementIdDiff } from '../.harness/src/workflow/stage-input.mjs';
import { COMPARES_ITSELF, staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';

const doc = (extra = '') => `# Req\n\n## Rules\n- BIZ-1: Users pay.\n  continued line\n- INV-2: Total >= 0.\n### EX-3 Refund\nBody.\n- AC-4: ok\n${extra}`;
const workspace = async () => { const root = await mkdtemp(join(tmpdir(), 'rid-')); await mkdir(join(root, '.io'), { recursive: true }); return root; };

test('id map covers item kinds', () => {
  const map = requirementIdDigests(doc('- NG-5: no\n- HS-6: h\n- EVT-7: e\n'));
  assert.deepEqual(Object.keys(map).sort(), ['AC-4', 'BIZ-1', 'EVT-7', 'EX-3', 'HS-6', 'INV-2', 'NG-5']);
});
test('diff on edit, remove, add', () => {
  const before = requirementIdDigests(doc());
  const after = requirementIdDigests(doc().replace('Users pay.', 'Users pay twice.').replace('- INV-2: Total >= 0.\n', '') + '- BIZ-9: new\n');
  assert.deepEqual(diffRequirementIds(before, after), { removed_ids: ['INV-2'], changed_ids: ['BIZ-1'], added_ids: ['BIZ-9'] });
});
test('first completion has no diff; second records one; unreadable tolerated', async () => {
  const root = await workspace();
  await recordRequirementIds({ root, planSetId: 'p1', text: doc() });
  assert.equal(await readRequirementIdDiff({ root, planSetId: 'p1' }), null);
  await recordRequirementIds({ root, planSetId: 'p1', text: doc('- BIZ-9: new\n') });
  assert.deepEqual(await readRequirementIdDiff({ root, planSetId: 'p1' }), { removed_ids: [], changed_ids: [], added_ids: ['BIZ-9'] });
  await recordRequirementIds({ root, planSetId: 'p1', text: doc('- BIZ-9: new\n') });
  assert.deepEqual((await readRequirementIdDiff({ root, planSetId: 'p1' })).added_ids, ['BIZ-9']);
  assert.equal(await readRequirementIdDiff({ root, planSetId: 'missing' }), null);
});
test('recorded_at is stored, kept out of the plain read, and falls back to mtime', async () => {
  const root = await workspace();
  await recordRequirementIds({ root, planSetId: 'p1', text: doc() });
  await recordRequirementIds({ root, planSetId: 'p1', text: doc('- BIZ-9: new\n') });
  const path = sessionOutputPath(root, 'runtime/tactical-contract-review/p1.requirements-ids.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(Number.isFinite(Date.parse(record.recorded_at)));
  assert.equal((await readStampedRequirementIdDiff({ root, planSetId: 'p1' })).recorded_at, record.recorded_at);
  assert.deepEqual(Object.keys(await readRequirementIdDiff({ root, planSetId: 'p1' })), ['removed_ids', 'changed_ids', 'added_ids']);
  delete record.recorded_at;
  await writeFile(path, JSON.stringify(record));
  const old = new Date('2026-12-17T00:00:00Z');
  await utimes(path, old, old);
  assert.equal((await readStampedRequirementIdDiff({ root, planSetId: 'p1' })).recorded_at, old.toISOString());
});
test('a recorded diff counts only until a run of the stage has started after it', () => {
  const recorded = { removed_ids: [], changed_ids: ['BIZ-3'], added_ids: [], recorded_at: '2026-12-17T00:00:00.000Z' };
  const run = (status, started_at, extra = {}) => ({ status, started_at, ...extra });
  assert.equal(unreadRequirementIdDiff(null, run('completed', '2026-12-18T00:00:00Z')), null);
  assert.equal(unreadRequirementIdDiff(recorded, run('completed', '2026-12-18T00:00:00Z')), null);
  assert.equal(unreadRequirementIdDiff(recorded, run('blocked', '2026-12-17T00:00:00Z')), null);
  assert.equal(unreadRequirementIdDiff(recorded, run('waiting', '2026-12-16T00:00:00Z')), recorded);
  assert.equal(unreadRequirementIdDiff(recorded, undefined), recorded);
  assert.equal(unreadRequirementIdDiff(recorded, run('completed', 'garbage')), recorded);
  assert.equal(unreadRequirementIdDiff(recorded, run('completed', undefined)), recorded);
  assert.equal(unreadRequirementIdDiff(recorded, run('failed', '2026-12-19T00:00:00Z')), recorded, 'failed without a finished attempt keeps the diff');
  assert.equal(unreadRequirementIdDiff(recorded, run('failed', '2026-12-19T00:00:00Z', { attempts: [run('completed', '2026-12-18T00:00:00Z'), run('failed', '2026-12-19T00:00:00Z')] })), null);
  assert.equal(unreadRequirementIdDiff(recorded, run('failed', '2026-12-19T00:00:00Z', { attempts: [run('completed', '2026-12-16T00:00:00Z')] })), recorded);
});
test('feedback lists, caps and unlisted-id sentence', () => {
  const many = Array.from({ length: 45 }, (_, i) => `BIZ-${i + 1}`);
  const text = staleFeedback('domain-model', { owner_stage: 'requirements-fix', removed_ids: ['INV-2'], changed_ids: many, added_ids: ['BIZ-99'] });
  assert.match(text, /IDs removed from requirements: INV-2/);
  assert.doesNotMatch(COMPARES_ITSELF, /IDs|delta|only the listed/, 'a design built on event storming gets no list: its commands compare');
  assert.match(text, /IDs changed in requirements: BIZ-1, .*BIZ-40 \+5 more\./);
  assert.match(text, /IDs added: BIZ-99/);
  assert.match(text, /update only the listed ids/);
  assert.doesNotMatch(staleFeedback('domain-model', { owner_stage: 'requirements-fix' }), /update only the listed ids/);
});

test('input scope expands a directory ref into sorted files and still reads a plain file', async () => {
  const root = await workspace();
  await mkdir(join(root, 'docs/specs/p/diagrams/events/sub'), { recursive: true });
  await writeFile(join(root, 'docs/specs/p/diagrams/events/b.md'), 'covers AC-2');
  await writeFile(join(root, 'docs/specs/p/diagrams/events/sub/a.md'), 'covers BIZ-1');
  await writeFile(join(root, 'docs/specs/p/note.md'), 'INV-3');
  const inputRefs = [
    { base: 'workspace', path: 'docs/specs/p/diagrams/events', kind: 'event-diagrams', sha256: null },
    { base: 'workspace', path: 'docs/specs/p/note.md' },
  ];
  const scope = await captureRequirementInputScope({ root, planSetId: 'p', inputRefs });
  assert.deepEqual(scope.files.map((f) => f.path), ['docs/specs/p/diagrams/events/b.md', 'docs/specs/p/diagrams/events/sub/a.md', 'docs/specs/p/note.md']);
  assert.equal(scope.files[0].sha256, (await import('node:crypto')).createHash('sha256').update('covers AC-2').digest('hex'));
  assert.deepEqual(scope.ids, ['AC-2', 'BIZ-1', 'INV-3']);
});

test('id items own subheadings, repeated ids and long fences', () => {
  const base = (body, again = 'again') => `# R\n\n## A\n### AC-12 Title\nlead\n#### Detail\n${body}\n### AC-13 Other\nx\n\n## B\n### AC-12 Title\n${again}\n\n## C\n- BIZ-1: a\n\`\`\`\`md\n\`\`\`\n- BIZ-2: fake\n\`\`\`\n\`\`\`\`\nafter\n## D\nout\n`;
  const a = requirementIdDigests(base('one')), b = requirementIdDigests(base('two'));
  assert.deepEqual(diffRequirementIds(a, b), { removed_ids: [], changed_ids: ['AC-12'], added_ids: [] });
  const c = requirementIdDigests(base('one', 'changed second'));
  assert.deepEqual(diffRequirementIds(a, c).changed_ids, ['AC-12'], 'a repeated id counts');
  assert.ok(!('BIZ-2' in a), 'a shorter fence inside a longer one is text');
  const d = requirementIdDigests(base('one').replace('after', 'after more'));
  assert.notEqual(a['BIZ-1'], d['BIZ-1'], 'text after the fence stays in the list item');
  assert.equal(requirementIdDigests(base('one').replace('out', 'changed'))['BIZ-1'], a['BIZ-1'], 'a higher heading ends the item');
});

test('dropping the change history of an older document changes no id', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const text = (rule, history = '') => `# r\n\n### BIZ-01 글\n\n- 업무 규칙:\n  - INV-01 하나\n  - INV-02 ${rule}\n${history}\n## 6. 공통\n`;
  const old = text('둘', '- 출처·변경 이력:\n  - requirements: INV-02를 고침\n');
  await recordRequirementIds({ root, planSetId: 'p1', text: old });
  await recordRequirementIds({ root, planSetId: 'p1', text: text('둘'), previous: { fileText: old, review: null } });
  assert.equal(await readRequirementIdDiff({ root, planSetId: 'p1' }), null);
  await recordRequirementIds({ root, planSetId: 'p2', text: old });
  await recordRequirementIds({ root, planSetId: 'p2', text: text('셋'), previous: { fileText: old, review: null } });
  assert.deepEqual(await readRequirementIdDiff({ root, planSetId: 'p2' }), { removed_ids: [], changed_ids: ['INV-02'], added_ids: [] });
});
