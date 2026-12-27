import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unrecordedChildAgents } from '../.harness/src/workflow/hook-liveness.mjs';
import { finishNext } from '../.harness/src/workflow/stage-cli.mjs';

test('guidance for a hook that is not running asks for a Codex session restart instead of a relaunch', () => {
  const entry = { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', stageId: 'tactical-design', executionId: 'x' };
  assert.match(finishNext({ ...entry, hookDown: true }), /^Do not relaunch[\s\S]*restart the Codex session/);
  assert.doesNotMatch(finishNext(entry), /restart the Codex session/);
});

test('an unreadable execution yields no unrecorded children', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hook-liveness-'));
  try { assert.deepEqual(await unrecordedChildAgents({ root, executionId: 'missing', workerThreadId: 'w' }), []); }
  finally { await rm(root, { recursive: true, force: true }); }
});
