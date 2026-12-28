import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentedCommandRejection, documentedTestCommands, environmentBlockRejection, knownTestCommands, recordTestCommands } from '../.harness/src/workflow/test-commands.mjs';

const root = (t) => { const path = mkdtempSync(join(tmpdir(), 'test-commands-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };
const blocked = (test_runs) => ({ status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', result: { test_runs } });
const missing = { command: 'python3 -m pytest', outcome: 'not_runnable', notes: 'No module named pytest' };

test('a command that ran is known to the next worker until it no longer runs', (t) => {
  const dir = root(t);
  recordTestCommands({ root: dir, executionId: 'e1', raw: { result: { test_runs: [{ command: '.venv/bin/python  -m pytest', outcome: 'failed' }, missing] } } });
  assert.deepEqual(knownTestCommands(dir).map((entry) => entry.command), ['.venv/bin/python -m pytest']);
  recordTestCommands({ root: dir, executionId: 'e2', raw: { result: {} } });
  assert.equal(knownTestCommands(dir).length, 1);
  recordTestCommands({ root: dir, executionId: 'e3', raw: { result: { test_runs: [{ ...missing, command: '.venv/bin/python -m pytest' }] } } });
  assert.deepEqual(knownTestCommands(dir), []);
});

test('an environment block needs the tried commands, the known ones included', (t) => {
  const dir = root(t);
  assert.match(environmentBlockRejection({ root: dir, raw: blocked(undefined) }).message, /names no command/);
  assert.equal(environmentBlockRejection({ root: dir, raw: blocked([missing]) }), null);
  recordTestCommands({ root: dir, executionId: 'e1', raw: { result: { test_runs: [{ command: 'uv run pytest', outcome: 'passed' }] } } });
  assert.match(environmentBlockRejection({ root: dir, raw: blocked([missing]) }).message, /uv run pytest/);
  assert.equal(environmentBlockRejection({ root: dir, raw: blocked([missing, { ...missing, command: 'uv run pytest' }]) }), null);
  assert.equal(environmentBlockRejection({ root: dir, raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: {} } }), null);
});

test('a documented command that already ran in this worktree is not asked for again', (t) => {
  const dir = root(t), technology = '| unit-test-cli | SETTLED | `npm test`; `uv run pytest` |\n';
  recordTestCommands({ root: dir, executionId: 'e1', raw: { result: { test_runs: [{ command: 'npm test -- a', outcome: 'passed' }] } } });
  const { message } = documentedCommandRejection({ technology, root: dir, raw: { status: 'completed', code: 'OK', result: {} } });
  assert.match(message, /uv run pytest/); assert.doesNotMatch(message, /npm test/);
});

test('interface shows that each documented test command starts', () => {
  const technology = '| 항목 | 판정 | 근거 |\n| unit-test-cli | SETTLED | `cd src && ./gradlew test`; Python `python -m pytest`, `src/infra/compose.yaml` |\n';
  assert.deepEqual(documentedTestCommands(technology), ['cd src && ./gradlew test', 'python -m pytest']);
  const done = (test_runs) => documentedCommandRejection({ technology, raw: { status: 'completed', code: 'OK', result: { test_runs } } });
  const gradle = { command: 'cd src && ./gradlew test --tests A', outcome: 'failed' };
  assert.match(done([gradle]).message, /python -m pytest/);
  assert.match(done([gradle, { command: 'python -m pytest', outcome: 'not_runnable' }]).message, /python -m pytest/);
  assert.equal(done([gradle, { command: 'python -m pytest', outcome: 'not_runnable', notes: 'no Python code yet' }]), null);
  assert.equal(documentedCommandRejection({ technology: '', raw: { status: 'completed', code: 'OK', result: {} } }), null);
});
