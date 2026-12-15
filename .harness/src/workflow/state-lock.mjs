import { mkdir, readdir, rm, rmdir, stat, unlink, readFile, writeFile } from 'node:fs/promises';
import { readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// The lock stays a bare directory so that it excludes older installs and their leftovers can be reclaimed.
const OWNER = /^owner-.+\.json$/;
const RECLAIM = 'reclaim';
const LEGACY_STALE_MS = 5 * 60_000;
const DEFAULT_WAIT_MS = 60_000;

async function startOf(pid) {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return null; }
}

async function ownerDead(owner) {
  if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  const start = owner.start ? await startOf(owner.pid) : null;
  return Boolean(start && start !== owner.start);
}

async function inspect(path) {
  try {
    const info = await stat(path, { bigint: true });
    const names = await readdir(path);
    const name = names.find((entry) => OWNER.test(entry));
    let owner = null;
    if (name) { try { owner = JSON.parse(await readFile(join(path, name), 'utf8')); } catch { /* being written */ } }
    return { id: `${info.ino}:${info.birthtimeNs}`, age: Date.now() - Number(info.mtimeMs), name, owner };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Only one contender can unlink a given owner file, or create the reclaim marker of a given directory.
async function reclaim(path, held) {
  try {
    if (held.name && held.owner) {
      if (!await ownerDead(held.owner)) return false;
      await unlink(join(path, held.name));
      await rmdir(path);
      return true;
    }
    // No readable owner: a lock of the old code, or a process that died while taking it.
    if (held.age < LEGACY_STALE_MS) return false;
    await writeFile(join(path, RECLAIM), '', { flag: 'wx' });
    const now = await inspect(path);
    if (now?.id !== held.id || (now.owner && !await ownerDead(now.owner))) return false;
    await rm(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) return false;
    throw error;
  }
}

function lockedError(path, held) {
  const holder = held?.owner ? `process ${held.owner.pid} on ${held.owner.host} since ${held.owner.time}` : 'an unrecorded owner';
  const error = new Error(`Harness state is locked by ${holder}: ${path}`);
  error.code = 'STATE_LOCKED';
  error.explained = {
    error: error.message,
    code: 'STATE_LOCKED',
    why: `Another harness command holds the state lock (${holder}). Nothing was changed.`,
    next: ['Wait for that command to end, then run the same command again.'],
  };
  return error;
}

export async function acquireStateLock(path, { waitMs = Number(process.env.HARNESS_STATE_LOCK_WAIT_MS ?? DEFAULT_WAIT_MS) } = {}) {
  const name = `owner-${randomUUID()}.json`;
  const record = JSON.stringify({ pid: process.pid, host: hostname(), time: new Date().toISOString(), start: await startOf(process.pid) });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(path);
      await writeFile(join(path, name), record, { flag: 'wx' });
      break;
    } catch (error) {
      // ENOENT on the owner file: the directory was reclaimed between the two steps.
      if (error.code === 'ENOENT' && (await stat(join(path, '..')).catch(() => null))) continue;
      if (error.code !== 'EEXIST') throw error;
    }
    const held = await inspect(path);
    if (!held || await reclaim(path, held)) continue;
    if (Date.now() >= deadline) throw lockedError(path, held);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const releaseSync = () => {
    try {
      unlinkSync(join(path, name));
      if (!readdirSync(path).length) rmdirSync(path);
    } catch { /* already released */ }
  };
  const onSignal = (signal) => {
    releaseSync();
    process.removeListener(signal, onSignal);
    if (!process.listenerCount(signal)) process.kill(process.pid, signal);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return async () => {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    releaseSync();
  };
}
