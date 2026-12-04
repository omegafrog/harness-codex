import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';

// The runner, not the requirements model, records which requirement ids a requirements-fix completion removed, changed or added.
// Structural only: an item is a list line or heading that starts with an id, through the next item or heading.
const ITEM = /^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?[*_`\[]*((?:BIZ|INV|EX|AC|NG|HS|EVT)-\d+)\b/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const digest = (value) => createHash('sha256').update(value).digest('hex');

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
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, current, previous: prior ? prior.current : null, diff: prior ? diffRequirementIds(prior.current, current) : null }));
}

// The recorded diff, or null when there is no usable record or no previous map.
export async function readRequirementIdDiff({ root, planSetId }) {
  try {
    const parsed = JSON.parse(await readFile(recordPath(root, planSetId), 'utf8'));
    const diff = parsed?.diff;
    if (!diff || !isMap(parsed.current) || !isMap(parsed.previous)) return null;
    const list = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && /^[A-Z]+-\d+$/.test(id)) : []);
    return { removed_ids: list(diff.removed_ids), changed_ids: list(diff.changed_ids), added_ids: list(diff.added_ids) };
  } catch { return null; }
}
