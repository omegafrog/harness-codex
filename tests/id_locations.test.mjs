import test from 'node:test';
import assert from 'node:assert/strict';
import { idLocations } from '../.harness/src/workflow/id-locations.mjs';

test('an id in prose maps to its enclosing section, up to the next heading of the same or higher level', () => {
  const text = ['# T', '## A', 'INV-1 holds', '### A1', 'sub', '## B', 'INV-10 other'].join('\n');
  const { ranges } = idLocations({ text, ids: ['INV-1'], path: 'p' });
  assert.deepEqual(ranges, [{ from: 2, to: 5, heading: 'A', ids: ['INV-1'] }]);
});

test('overlapping and adjoining ranges merge with their ids', () => {
  const text = ['# T', '## A', 'INV-1', 'INV-2', '## B', 'INV-3', '## C', 'x'].join('\n');
  const { ranges } = idLocations({ text, ids: ['INV-1', 'INV-2', 'INV-3'], path: 'p' });
  assert.deepEqual(ranges, [{ from: 2, to: 6, heading: 'A', ids: ['INV-1', 'INV-2', 'INV-3'] }]);
});

test('a large section lists only the table header and the matching row', () => {
  const rows = Array.from({ length: 200 }, (_, i) => `| R-${i} | v |`);
  const text = ['# T', '## Big', '| id | v |', '|---|---|', ...rows].join('\n');
  const { ranges } = idLocations({ text, ids: ['R-150'], path: 'p' });
  assert.deepEqual(ranges.map((r) => [r.from, r.to]), [[3, 4], [155, 155]]);
});

test('an id is word-bounded and an absent id yields no range', () => {
  const { ranges } = idLocations({ text: '# T\nINV-10\n', ids: ['INV-1', 'EX-9'], path: 'p' });
  assert.deepEqual(ranges, []);
});
