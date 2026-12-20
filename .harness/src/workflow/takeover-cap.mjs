// A stage whose worker retries hit the cap resumes through takeover only after the user sent a message since the cap.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const readCapped = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')) || {}; } catch { return {}; } };

// Keeps the first cap time so repeated cap reports do not move it forward.
export function recordCapped(path, stageId, now = new Date().toISOString()) {
  const capped = readCapped(path);
  if (capped[stageId]) return capped[stageId];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...capped, [stageId]: now }, null, 2)}\n`);
  return now;
}

export function clearCapped(path, stageId) {
  const capped = readCapped(path);
  if (!capped[stageId]) return;
  delete capped[stageId];
  if (Object.keys(capped).length) writeFileSync(path, `${JSON.stringify(capped, null, 2)}\n`);
  else rmSync(path, { force: true });
}

// cappedAt is null for a stage that never hit the cap; an unreadable transcript does not block.
export function takeoverAllowed({ cappedAt, spoke, readable }) {
  if (!cappedAt) return { allowed: true, reset: false };
  if (spoke) return { allowed: true, reset: true };
  if (readable === false) return { allowed: true, reset: true, unverified: true };
  return { allowed: false, reset: false };
}

export const TAKEOVER_NEEDS_USER_NEXT = 'This stage already used its automatic retries and the user has not written since. Report the failure and its evidence to the user in Korean, then wait for the user\'s own message. Run `node .harness/scripts/harness.mjs next --take-over` only after the user asks to continue; do not run it on your own.';
