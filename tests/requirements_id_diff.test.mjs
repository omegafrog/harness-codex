import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requirementIdDigests, diffRequirementIds, recordRequirementIds, readRequirementIdDiff, captureRequirementInputScope } from '../.harness/src/workflow/requirements-id-diff.mjs';
import { staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';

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
test('feedback lists, caps and unlisted-id sentence', () => {
  const many = Array.from({ length: 45 }, (_, i) => `BIZ-${i + 1}`);
  const text = staleFeedback('domain-model', { owner_stage: 'requirements-fix', removed_ids: ['INV-2'], changed_ids: many, added_ids: ['BIZ-99'] });
  assert.match(text, /IDs removed from requirements: INV-2/);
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
