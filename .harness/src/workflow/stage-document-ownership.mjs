// ADR-016 D2: stage workers write their own documents directly. start records what the working tree already changed;
// finish compares against it, and any document another stage owns that changed in between is returned to the worker.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DOCUMENT_STAGES, isStageDocumentTarget } from './stage-documents.mjs';
import { TACTICAL_DESIGN_STAGES } from './worktree-stages.mjs';

function changedFiles(root) {
  const result = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) return {};
  const files = {};
  const entries = result.stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    if (/^[RC]/.test(entry)) i += 1; // the rename source follows as its own entry
    const path = entry.slice(3);
    if (path.startsWith('.io/')) continue;
    let hash = 'deleted';
    try { hash = createHash('sha256').update(readFileSync(join(root, path))).digest('hex'); } catch { /* deleted or unreadable */ }
    files[path] = hash;
  }
  return files;
}

export function snapshotStageDocuments(root, baselinePath) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify({ files: changedFiles(root) })}\n`);
}

// Changed paths since start that some other stage owns, each with its owner stages. No baseline (an execution started
// before this check existed) means nothing is judged.
export function unownedStageChanges(root, skill, planSetId, baselinePath) {
  let baseline;
  try { baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).files || {}; } catch { return []; }
  const unowned = [];
  for (const [path, hash] of Object.entries(changedFiles(root))) {
    if (baseline[path] === hash || isStageDocumentTarget(skill, planSetId, path)
      || (TACTICAL_DESIGN_STAGES.includes(skill) && path === `docs/specs/${planSetId}/requirements.md`)) continue;
    const owners = DOCUMENT_STAGES.filter((stage) => stage !== skill && isStageDocumentTarget(stage, planSetId, path));
    if (owners.length) unowned.push({ path, owner_stages: owners });
  }
  return unowned;
}
