import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// ADR-016 D4: state.json (and the `state` of workflow.json) is written only as the event-log projection.
// No module but state-projection.mjs may write either file; archive copies (`join(archive, 'state.json')`) are backups.
const root = new URL('..', import.meta.url).pathname;
const PROJECTION = '.harness/src/workflow/state-projection.mjs';
const WRITE = /\b(writeFile|writeFileSync|writeJson|rename|renameSync|copyFile|copyFileSync|appendFile|appendFileSync)\s*\(/;
const STATE_TARGET = /\b(statePath|workflowPath)\b|['"`][^'"`]*\b(state|workflow)\.json['"`]/;

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.(mjs|js|cjs)$/.test(name) ? [path] : [];
  });
}

test('only the projection writer writes state.json or workflow.json', () => {
  const offenders = [];
  for (const file of [...sources(join(root, '.harness/src')), ...sources(join(root, '.harness/scripts'))]) {
    const rel = relative(root, file);
    if (rel === PROJECTION) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (!WRITE.test(line) || !STATE_TARGET.test(line)) return;
      if (/join\(\s*archive\b/.test(line)) return;
      offenders.push(`${rel}:${index + 1}: ${line.trim().slice(0, 160)}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('the guard recognizes a direct state write', () => {
  const line = "    await writeFile(statePath, JSON.stringify(state));";
  assert.ok(WRITE.test(line) && STATE_TARGET.test(line));
  assert.ok(WRITE.test("writeJson(join(io, 'runtime/orchestrator/state.json'), next)") && STATE_TARGET.test("writeJson(join(io, 'runtime/orchestrator/state.json'), next)"));
});
