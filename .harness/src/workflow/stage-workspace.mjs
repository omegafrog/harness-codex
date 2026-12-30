// What every stage used to look up by itself: the workspace check, the fixed document paths of its plan set with whether they
// exist, and what tracked source there is. The runner puts it in the input as `context.workspace`.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceDocumentIndex } from './document-index.mjs';
import { outsideTacticalDesign } from './requirements-review.mjs';
import { inspectWorkspace } from '../../scripts/workspace-preflight-core.mjs';

const SPEC_DOCUMENTS = ['stakeholder-analysis.md', 'requirements.md', 'domain-links.json', 'event-storming.md', 'tactical-design.md'];
const IMPLEMENTATION_DOCUMENTS = ['technology.md', 'ui.md', 'ui-handoff.md', 'api.md', 'data.md'];
const PROJECT_DOCUMENTS = ['CONTEXT.md', 'CONTEXT-MAP.md', 'docs/architecture/domain-model.md', '.harness/agents/EXEC.md'];
const NOT_SOURCE = /^(\.|docs\/|CONTEXT(-MAP)?\.md$|AGENTS\.md$|CLAUDE\.md$|README)/;

// `compact` leaves out the lists a stage that reads only its assigned ticket never uses: the existing document paths, the decision
// records and the per-area file counts. The workspace check, `head`, the absent document paths and the tracked-file count stay.
export async function stageWorkspace(root, planSetId, { compact = false, stageId = null } = {}) {
  const git = (...args) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const { valid, reason } = await inspectWorkspace({ workspaceRoot: root, cwd: root });
  const paths = [
    ...(planSetId ? [...SPEC_DOCUMENTS.map((name) => `docs/specs/${planSetId}/${name}`), ...IMPLEMENTATION_DOCUMENTS.map((name) => `docs/implementation/${planSetId}/${name}`)] : []),
    ...PROJECT_DOCUMENTS,
  ].filter((path) => !outsideTacticalDesign(path, stageId));
  const adr = join(root, 'docs/adr');
  const adrs = existsSync(adr) ? readdirSync(adr).filter((name) => name.endsWith('.md')).sort().map((name) => `docs/adr/${name}`) : [];
  const source = git('ls-files', '-z').split('\0').filter((path) => path && !NOT_SOURCE.test(path));
  const areas = {};
  for (const path of source) {
    const parts = path.split('/');
    const area = parts.length === 1 ? '(root)' : parts.slice(0, Math.min(2, parts.length - 1)).join('/');
    areas[area] = (areas[area] || 0) + 1;
  }
  const largest = Object.entries(areas).sort((a, b) => b[1] - a[1]).slice(0, 20);
  const absent = paths.filter((path) => !existsSync(join(root, path)));
  const document_index = workspaceDocumentIndex(root, paths);
  return {
    preflight: { valid, ...(valid ? {} : { reason }) },
    ...(Object.keys(document_index).length ? { document_index } : {}),
    head: git('rev-parse', 'HEAD').trim() || null,
    documents: compact ? { absent } : { existing: paths.filter((path) => existsSync(join(root, path))), absent, adrs },
    source: compact ? { tracked_files: source.length } : { tracked_files: source.length, areas: Object.fromEntries(largest) },
  };
}
