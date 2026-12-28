import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sourceDigests } from '../.harness/src/workflow/source-digest-cache.mjs';

test('a file is read again only when its stat changed, and a just written file is never reused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-digests-'));
  try {
    mkdirSync(join(root, '.io/runtime'), { recursive: true });
    writeFileSync(join(root, 'a'), 'one'); writeFileSync(join(root, 'b'), 'two');
    const read = [];
    const compute = async (path) => { read.push(path); return readFileSync(join(root, path), 'utf8'); };
    const run = async () => { read.length = 0; return Object.fromEntries(await sourceDigests({ root, paths: ['a', 'b'], compute })); };
    await run(); await run();
    assert.deepEqual(read, ['a', 'b'], 'fresh files are read each time');
    await new Promise((resolve) => setTimeout(resolve, 2100));
    await run();
    assert.deepEqual(await run(), { a: 'one', b: 'two' });
    assert.deepEqual(read, []);
    const { atime, mtime } = statSync(join(root, 'a'));
    writeFileSync(join(root, 'a'), 'ONE'); utimesSync(join(root, 'a'), atime, mtime);
    assert.deepEqual(await run(), { a: 'ONE', b: 'two' }, 'same size and mtime still differ in ctime');
    assert.deepEqual(read, ['a']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
