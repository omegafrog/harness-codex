import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTables, structureOf } from '../.harness/src/workflow/structure-model.mjs';
import * as domainGate from '../.harness/src/workflow/domain-model-gate.mjs';

const doc = '## 1 A\n\n| ID | 내용 |\n|---|---|\n| BIZ-1 | a \\| b |\n| - | - |\n\n```\n| X | Y |\n|---|---|\n| 1 | 2 |\n```\n';

test('one parser reads a document once into an immutable shared model', () => {
  const first = parseTables(doc);
  assert.equal(parseTables(doc), first);
  assert.deepEqual(first.map((table) => table.header), [['ID', '내용']]);
  assert.deepEqual(first[0].rows, [{ ID: 'BIZ-1', 내용: 'a | b' }]);
  assert.ok(Object.isFrozen(first[0].rows[0]));
  assert.deepEqual(Object.keys(structureOf(doc).sections), ['1']);
});

test('the gates read tables through the structure model', () => {
  assert.equal(domainGate.parseTables, parseTables);
});
