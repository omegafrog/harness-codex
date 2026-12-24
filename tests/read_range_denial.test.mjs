import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { largeReadDenial } from '../.harness/src/workflow/document-index.mjs';

const dir = mkdtempSync(join(tmpdir(), 'readrange-'));
const doc = join(dir, 'd.md');
writeFileSync(doc, Array.from({ length: 60 }, (_, i) => `| AS-${i} | ${'가'.repeat(1500)} |`).join('\n'));

test('a range over one Read is denied with the exact range that fits', () => {
  const reason = largeReadDenial(doc, { offset: 10, limit: 40 });
  const m = reason.match(/offset 10 limit (\d+)/);
  assert.ok(m, reason);
  const n = Number(m[1]);
  assert.ok(n >= 1 && n < 40);
  assert.equal(largeReadDenial(doc, { offset: 10, limit: n }), null);
});

test('a range that fits and a short file are allowed', () => {
  assert.equal(largeReadDenial(doc, { offset: 1, limit: 5 }), null);
  const small = join(dir, 's.md'); writeFileSync(small, 'short\n');
  assert.equal(largeReadDenial(small, {}), null);
});

test('a single line over one Read points to grep', () => {
  const huge = join(dir, 'h.md'); writeFileSync(huge, `a\n${'가'.repeat(20000)}\n`);
  assert.match(largeReadDenial(huge, { offset: 2, limit: 1 }), /grep -n/);
});
