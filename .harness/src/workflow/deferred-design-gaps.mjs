import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Design gaps that tactical-code tickets reported (blocked / DEPENDENCY_INCOMPLETE with a design owner_stage) while other
// tickets could still be implemented. The owner reopens once, with every gap, when no ticket is startable.
// Shape: { [planSetId]: [{ plan_id, owner_stage, gap, execution_id, result_ref, result_session_directory }] }
export const DEFERRED_GAPS_PATH = '.io/runtime/orchestrator/deferred-design-gaps.json';
export const DEFERRED_GAPS_BYTES = 6144;

export function readDeferredGaps(root) {
  const path = join(root, DEFERRED_GAPS_PATH);
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('deferred design gaps file is malformed');
  return parsed;
}

export function writeDeferredGaps(root, value) {
  const path = join(root, DEFERRED_GAPS_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function recordDeferredGap(root, planSetId, item) {
  const all = readDeferredGaps(root);
  const list = (all[planSetId] || []).filter((entry) => entry.execution_id !== item.execution_id && entry.plan_id !== item.plan_id);
  all[planSetId] = [...list, item];
  writeDeferredGaps(root, all);
  return all[planSetId];
}

// A ticket that was completed after its gap was deferred no longer carries that gap to the owner.
export function dropDeferredGap(root, planSetId, planId) {
  try {
    const all = readDeferredGaps(root);
    const list = all[planSetId];
    if (!Array.isArray(list) || !list.some((entry) => entry.plan_id === planId)) return;
    const kept = list.filter((entry) => entry.plan_id !== planId);
    if (kept.length) all[planSetId] = kept; else delete all[planSetId];
    writeDeferredGaps(root, all);
  } catch { /* unreadable: nothing to drop */ }
}

export function clearDeferredGaps(root, planSetId) {
  const all = readDeferredGaps(root);
  if (!(planSetId in all)) return;
  delete all[planSetId];
  writeDeferredGaps(root, all);
}

// Plan ids of tickets that are blocked on a deferred design gap. Never throws: an unreadable file defers nothing.
export function deferredPlanIds(root, planSetId) {
  try { return new Set((readDeferredGaps(root)[planSetId] || []).map((entry) => entry.plan_id)); } catch { return new Set(); }
}

// The plan set whose deferred gaps include the blocked execution, or null.
export function deferredSetOf(root, executionId) {
  try {
    for (const [planSetId, list] of Object.entries(readDeferredGaps(root))) if (Array.isArray(list) && list.some((entry) => entry.execution_id === executionId)) return { planSetId, entries: list };
  } catch { /* unreadable: no deferral */ }
  return null;
}

// Keeps the merged gap text under ~6 KB: every gap gets an equal share.
export function boundedGaps(entries, limit = DEFERRED_GAPS_BYTES) {
  const share = Math.max(200, Math.floor(limit / Math.max(1, entries.length)) - 80);
  return entries.map((entry) => ({ ...entry, gap: String(entry.gap ?? '').length > share ? `${String(entry.gap).slice(0, share)}…` : String(entry.gap ?? '') }));
}

export function mergedGapText(entries) {
  return boundedGaps(entries).map((entry) => `- ${entry.plan_id} (${entry.owner_stage}): ${entry.gap}`).join('\n');
}

// The ticket plan_id a tactical-code execution implemented; null for a batch or when the input cannot be read.
export function planOfExecution(root, executionId) {
  const script = 'const {findExecutionInput}=await import(process.argv[1]); const r=await findExecutionInput(process.argv[2],process.argv[3]); const c=r?.input?.context||{}; process.stdout.write(JSON.stringify(c.plan_ids&&c.plan_ids.length>1?null:(c.plan_id??c.plan_ids?.[0]??null)));';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, new URL('./execution-input.mjs', import.meta.url).href, root, executionId], { cwd: root, encoding: 'utf8', timeout: 30000 });
  if (child.error || child.status !== 0) return null;
  try { const id = JSON.parse(child.stdout); return typeof id === 'string' && !id.includes(',') ? id : null; } catch { return null; }
}
