// ADR-016 D2: stage workers write their own documents directly. start records what the working tree already changed;
// finish compares against it, and any document another stage owns that changed in between is returned to the worker.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DOCUMENT_STAGES, isStageDocumentTarget } from './stage-documents.mjs';
import { TACTICAL_DESIGN_STAGES } from './worktree-stages.mjs';

function changedFiles(root, { strict = false } = {}) {
  const result = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...(strict ? ['--no-renames'] : [])], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    if (strict) throw new Error('Quick-fix workspace changes could not be inspected');
    return {};
  }
  const files = {};
  const entries = result.stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    if (!strict && /^[RC]/.test(entry)) i += 1; // the rename source follows as its own entry
    const path = entry.slice(3);
    if (path.startsWith('.io/')) continue;
    let hash = 'deleted';
    try { hash = createHash('sha256').update(readFileSync(join(root, path))).digest('hex'); } catch { /* deleted or unreadable */ }
    files[path] = strict ? entry.slice(0, 2) + ':' + hash : hash;
  }
  return files;
}

export function quickFixWorkspaceSnapshot(root) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (head.status !== 0 || !/^[a-f0-9]{40}$/.test(head.stdout.trim())) throw new Error('Quick-fix baseline commit could not be inspected');
  return { head: head.stdout.trim(), files: changedFiles(root, { strict: true }) };
}

export function snapshotStageDocuments(root, baselinePath) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify({ files: changedFiles(root) })}\n`);
}

// Changes whenever an uncommitted document under docs/ or a context document changes.
export const documentSignature = (root) => createHash('sha256').update(JSON.stringify(Object.entries(changedFiles(root)).filter(([path]) => path.startsWith('docs/') || path.startsWith('CONTEXT')).sort())).digest('hex');

// Every path changed since start; null when the execution has no baseline.
export function changedSinceBaseline(root, baselinePath) {
  let baseline;
  try { baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).files || {}; } catch { return null; }
  const now = changedFiles(root);
  return [...new Set([...Object.keys(now), ...Object.keys(baseline)])].filter((path) => now[path] !== baseline[path]);
}

// Changed paths since start that some other stage owns, each with its owner stages. No baseline (an execution started
// before this check existed) means nothing is judged.
export function unownedStageChanges(root, skill, planSetId, baselinePath, options) {
  let baseline;
  try { baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).files || {}; } catch { return []; }
  const unowned = [];
  for (const [path, hash] of Object.entries(changedFiles(root))) {
    if (baseline[path] === hash || isStageDocumentTarget(skill, planSetId, path, options)
      || (TACTICAL_DESIGN_STAGES.includes(skill) && path === `docs/specs/${planSetId}/requirements.md`)) continue;
    const owners = DOCUMENT_STAGES.filter((stage) => stage !== skill && isStageDocumentTarget(stage, planSetId, path));
    if (owners.length) unowned.push({ path, owner_stages: owners });
  }
  return unowned;
}
