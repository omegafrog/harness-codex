import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireStateLock } from '../.harness/src/workflow/state-lock.mjs';

const lockIn = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'state-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, '.state.lock');
};
const heldBy = async (path, pid) => {
  await mkdir(path);
  await writeFile(join(path, 'owner-x.json'), JSON.stringify({ pid, host: hostname(), time: 'now' }));
};
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('a dead owner lock is reclaimed by exactly one holder at a time', async (t) => {
  const path = await lockIn(t);
  await heldBy(path, deadPid());
  let holders = 0;
  await Promise.all([1, 2, 3].map(async () => {
    const release = await acquireStateLock(path, { waitMs: 5000 });
    assert.equal(++holders, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    holders -= 1;
    await release();
  }));
  assert.equal(existsSync(path), false);
});

test('a live owner lock is waited for and never reclaimed', async (t) => {
  const path = await lockIn(t);
  await heldBy(path, process.pid);
  await assert.rejects(acquireStateLock(path, { waitMs: 150 }), (error) => error.code === 'STATE_LOCKED' && error.message.includes(`process ${process.pid}`));
  assert.equal(existsSync(join(path, 'owner-x.json')), true);
  setTimeout(() => rm(path, { recursive: true }), 150);
  await (await acquireStateLock(path, { waitMs: 5000 }))();
});

test('an ownerless lock of the old code is reclaimed only once it is old', async (t) => {
  const path = await lockIn(t);
  await mkdir(path);
  await assert.rejects(acquireStateLock(path, { waitMs: 50 }), { code: 'STATE_LOCKED' });
  const past = new Date(Date.now() - 3600_000);
  await utimes(path, past, past);
  await (await acquireStateLock(path, { waitMs: 50 }))();
  assert.equal(existsSync(path), false);
});

test('an interrupted holder leaves no lock behind', async (t) => {
  const path = await lockIn(t);
  const module = new URL('../.harness/src/workflow/state-lock.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import { acquireStateLock } from '${module}';
await acquireStateLock(process.argv[1]); process.kill(process.pid, 'SIGINT'); setTimeout(() => {}, 5000);`, path]);
  assert.equal(child.signal, 'SIGINT');
  assert.equal(existsSync(path), false);
});
