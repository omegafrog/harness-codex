import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix, sep } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { findExecutionInput } from './execution-input.mjs';
import { mergedStageId } from './worktree-stages.mjs';

// The runner, not the requirements model, records which requirement ids a requirements-fix completion removed, changed or added.
// Structural only: an item is a list line or heading that starts with an id, through the next item or heading.
const ITEM = /^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?[*_`\[]*((?:BIZ|INV|EX|AC|NG|HS|EVT)-\d+)\b/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const REQUIREMENT_ID = /\b(?:BIZ|INV|EX|AC)-\d+\b/g;

// A directory reference expands to its regular files, recursively and sorted; symlinks and non-files are skipped.
async function expandWorkspaceFiles(root, path) {
  const info = await lstat(join(root, path)).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return [];
  if (!info.isDirectory()) return [path];
  const out = [];
  const names = (await readdir(join(root, path))).sort();
  for (const name of names) {
    const child = posix.join(path.split(sep).join('/'), name);
    const childInfo = await lstat(join(root, child));
    if (childInfo.isSymbolicLink()) continue;
    if (childInfo.isDirectory()) out.push(...await expandWorkspaceFiles(root, child));
    else if (childInfo.isFile()) { await assertWorkspaceTarget(root, child); out.push(child); }
  }
  return out;
}

// Capture the requirement IDs and exact workspace inputs a downstream run actually saw.
// The living requirements document is excluded: it is the source of the diff, not proof
// that a particular downstream stage consumed a changed item.
export async function captureRequirementInputScope({ root, planSetId, inputRefs }) {
  const requirementsPath = `docs/specs/${planSetId}/requirements.md`;
  const files = [];
  const ids = new Set();
  for (const reference of inputRefs || []) {
    if (reference?.base !== 'workspace' || typeof reference.path !== 'string' || reference.path === requirementsPath) continue;
    await assertWorkspaceTarget(root, reference.path);
    for (const path of await expandWorkspaceFiles(root, reference.path)) {
      const content = await readFile(join(root, path), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (content === null) continue;
      files.push({ path, sha256: createHash('sha256').update(content).digest('hex') });
      for (const id of content.match(REQUIREMENT_ID) || []) ids.add(id);
    }
  }
  return { ids: [...ids].sort(), files };
}

export function requirementIdDigests(text) {
  const items = new Map();
  let id = null;
  let lines = [];
  const flush = () => { if (id && !items.has(id)) items.set(id, digest(lines.join('\n').replace(/\s+/g, ' ').trim())); };
  let fenced = false;
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; if (id) lines.push(line); continue; }
    const match = fenced ? null : ITEM.exec(line);
    if (match || (!fenced && HEADING.test(line))) { flush(); id = match ? match[1] : null; lines = match ? [line] : []; continue; }
    if (id) lines.push(line);
  }
  flush();
  return Object.fromEntries(items);
}

export function diffRequirementIds(previous, current) {
  const ids = (a, b, test) => Object.keys(a).filter((id) => test(id, b)).sort();
  return {
    removed_ids: ids(previous, current, (id, other) => !(id in other)),
    changed_ids: ids(current, previous, (id, other) => id in other && other[id] !== current[id]),
    added_ids: ids(current, previous, (id, other) => !(id in other)),
  };
}

const recordPath = (root, planSetId) => sessionOutputPath(root, `runtime/tactical-contract-review/${planSetId}.requirements-ids.json`);
const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((item) => typeof item === 'string');

// Called when requirements-fix completes. An unchanged completion keeps the earlier record, so its diff is not lost before downstream stages read it.
export async function recordRequirementIds({ root, planSetId, text }) {
  if (text === null || text === undefined) return;
  const current = requirementIdDigests(String(text));
  const path = recordPath(root, planSetId);
  let prior = null;
  try { const parsed = JSON.parse(await readFile(path, 'utf8')); if (isMap(parsed?.current)) prior = parsed; } catch { /* no usable record: no diff */ }
  if (prior && JSON.stringify(prior.current) === JSON.stringify(current)) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, current, previous: prior ? prior.current : null, diff: prior ? diffRequirementIds(prior.current, current) : null, recorded_at: new Date().toISOString() }));
}

// The recorded diff, or null when there is no usable record or no previous map.
export async function readRequirementIdDiff({ root, planSetId }) {
  const stamped = await readStampedRequirementIdDiff({ root, planSetId });
  return stamped ? { removed_ids: stamped.removed_ids, changed_ids: stamped.changed_ids, added_ids: stamped.added_ids } : null;
}

// The same diff plus when it was recorded: the record's `recorded_at`, or the file's mtime for a record written before it existed.
export async function readStampedRequirementIdDiff({ root, planSetId }) {
  try {
    const path = recordPath(root, planSetId);
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    const diff = parsed?.diff;
    if (!diff || !isMap(parsed.current) || !isMap(parsed.previous)) return null;
    const list = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && /^[A-Z]+-\d+$/.test(id)) : []);
    const recordedAt = typeof parsed.recorded_at === 'string' && Number.isFinite(Date.parse(parsed.recorded_at)) ? parsed.recorded_at : (await stat(path)).mtime.toISOString();
    return { removed_ids: list(diff.removed_ids), changed_ids: list(diff.changed_ids), added_ids: list(diff.added_ids), recorded_at: recordedAt };
  } catch { return null; }
}

// Release only downstream results whose recorded workspace inputs are byte-for-byte
// unchanged and whose declared requirement IDs do not overlap a changed/removed ID.
// Additions fail closed: a prior input cannot prove that a newly introduced ID is irrelevant.
export async function retainUnchangedRequirementStages({ root, state, planSetId, revisionExecutionId, now = new Date().toISOString() }) {
  const diff = await readRequirementIdDiff({ root, planSetId });
  const record = (retained, reason) => {
    const audit = { revision_execution_id: revisionExecutionId, at: now, ...(diff || {}), retained_stages: retained, reason };
    state.requirement_revision_reuse = [...(state.requirement_revision_reuse || []), audit].slice(-20);
    return { retained, reason };
  };
  if (!diff) return record([], 'missing_id_diff');
  if (diff.added_ids.length) return record([], 'added_requirement_ids');
  const changed = new Set([...diff.changed_ids, ...diff.removed_ids]);
  const retained = [];
  for (const [stage, entry] of Object.entries(state.stages || {})) {
    const stale = entry?.stale;
    if (stale?.reason !== 'user_revision' || mergedStageId(stale.owner_stage) !== 'requirements' || stale.reopened_for !== revisionExecutionId
      || entry.status !== 'completed' || entry.code !== 'OK') continue;
    let previousInput;
    try { previousInput = (await findExecutionInput(root, entry.execution_id)).input; }
    catch { continue; }
    const scope = previousInput.context?.requirement_input_scope;
    if (!scope || !Array.isArray(scope.ids) || !Array.isArray(scope.files) || !scope.files.length) continue;
    if (scope.ids.some((id) => changed.has(id))) continue;
    let unchanged = true;
    for (const file of scope.files) {
      if (!file || typeof file.path !== 'string' || typeof file.sha256 !== 'string') { unchanged = false; break; }
      try {
        await assertWorkspaceTarget(root, file.path);
        const content = await readFile(join(root, file.path), 'utf8');
        if (createHash('sha256').update(content).digest('hex') !== file.sha256) { unchanged = false; break; }
      } catch { unchanged = false; break; }
    }
    if (!unchanged) continue;
    delete entry.stale;
    retained.push(stage);
  }
  return record(retained, retained.length ? 'unchanged_inputs_no_id_overlap' : 'no_proven_unaffected_stages');
}
