import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearCapped, readCapped, recordCapped, takeoverAllowed } from '../.harness/src/workflow/takeover-cap.mjs';

test('takeover decision', () => {
  assert.deepEqual(takeoverAllowed({ cappedAt: null, spoke: false, readable: true }), { allowed: true, reset: false });
  assert.equal(takeoverAllowed({ cappedAt: 't', spoke: false, readable: true }).allowed, false);
  assert.deepEqual(takeoverAllowed({ cappedAt: 't', spoke: true, readable: true }), { allowed: true, reset: true });
  assert.equal(takeoverAllowed({ cappedAt: 't', spoke: false, readable: false }).unverified, true);
});

test('cap time keeps the first value and clears', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'cap-')), 'o/next-capped.json');
  recordCapped(path, 'a', '1'); recordCapped(path, 'a', '2'); recordCapped(path, 'b', '3');
  assert.deepEqual(readCapped(path), { a: '1', b: '3' });
  clearCapped(path, 'a'); clearCapped(path, 'b');
  assert.equal(existsSync(path), false);
});
