import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OUTPUT_PATH, loadRegistry, renderRules, validateRegistry } from '../scripts/enforcement-map.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('every enforcement rule names checks and tests that exist', () => {
  assert.deepEqual(validateRegistry(loadRegistry(root), root), []);
});

test('a rule that references a missing test or check is rejected', () => {
  const errors = validateRegistry({ rules: [{ id: 'ENF-999', section: 's', rule: 'r', enforcement: 'e', checks: ['.harness/src/missing.mjs'], tests: ['tests/missing.test.mjs'] }] }, root);
  assert.equal(errors.length, 2);
});

test('the generated rules file is up to date', async () => {
  const current = await readFile(join(root, OUTPUT_PATH), 'utf8');
  assert.equal(current, renderRules(loadRegistry(root)), 'run node scripts/enforcement-map.mjs');
});

test('the enforcement index stays a map of at most 100 lines that links the generated rules', async () => {
  const index = await readFile(join(root, 'docs/architecture/enforcement.md'), 'utf8');
  assert.ok(index.trimEnd().split('\n').length <= 100);
  assert.match(index, /\(enforcement-rules\.md\)/);
});
