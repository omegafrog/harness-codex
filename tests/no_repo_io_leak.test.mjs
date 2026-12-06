import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Tests must create workspaces under os.tmpdir(), never under the repo's own gitignored .io.
const ALLOWLIST = new Set([]);
const patterns = [
  /mkdtemp\([^)]*(?:resolve|join)\([^)]*['"`]\.io\b/,
  /mkdtemp\(\s*(?:resolve|join)\(\s*['"`]\.io\b/,
  /(?:resolve|join)\((?:process\.cwd\(\)|sourceRoot|repoRoot)\s*,\s*['"`]\.io\b/,
  /(?:mkdir|mkdtemp|writeFile|rm)\(\s*['"`]\.io\b/,
  /(?:mkdir|mkdtemp)\(resolve\(['"`]\.io\b/,
];

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'fixtures') out.push(...await files(path)); }
    else if (entry.name.endsWith('.mjs') && entry.name !== 'no_repo_io_leak.test.mjs') out.push(path);
  }
  return out;
}

test('tests never create directories under the repository .io', async () => {
  const offenders = [];
  for (const path of await files(new URL('.', import.meta.url).pathname)) {
    if (ALLOWLIST.has(path.split('/tests/')[1])) continue;
    const lines = (await readFile(path, 'utf8')).split('\n');
    lines.forEach((line, index) => { if (patterns.some((pattern) => pattern.test(line))) offenders.push(`${path}:${index + 1}`); });
  }
  assert.deepEqual(offenders, [], 'use tests/support/temp-dir.mjs or mkdtemp(join(tmpdir(), ...)) instead of the repo .io');
});
