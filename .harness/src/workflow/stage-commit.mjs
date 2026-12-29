import { execFile } from 'node:child_process';
import { TICKET_WORKTREE_DIRECTORY, receiptPaths } from './ticket-batch.mjs';
import { changedSinceBaseline } from './stage-document-ownership.mjs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { readContextDesign, sections } from './domain-model-gate.mjs';
import { joinRequirements, REQUIREMENTS_REVIEW_DOCUMENT } from './requirements-review.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, PRE_SPEC_STAGES, TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_STAGES, stageCovers } from './worktree-stages.mjs';

const git = async (root, ...args) => (await promisify(execFile)('git', args, { cwd: root, encoding: 'utf8' })).stdout.trim();
const PROTECTED_PATH = /^(?:\.git|\.io)(?:\/|$)/;

function validPath(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.startsWith(':')
    && !path.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') && !PROTECTED_PATH.test(path);
}

// Untracked, non-ignored files; -z keeps paths with spaces or non-ASCII characters literal.
const untrackedFiles = async (root) => (await promisify(execFile)('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
  .stdout.split('\0').filter((path) => path && !PROTECTED_PATH.test(path));

// One baseline per ticket (or stage), not per execution or session: a retry keeps the first one, so files left by an
// attempt that committed nothing still count as this ticket's work.
const untrackedBaselinePath = (root, input) => join(root, '.io/runtime/untracked-baselines',
  `${createHash('sha256').update(JSON.stringify([input.context?.plan_set_id ?? null, input.context?.plan_id || input.context?.stage_id || input.skill])).digest('hex')}.json`);

export async function recordUntrackedBaseline(root, input) {
  const path = untrackedBaselinePath(root, input);
  if (existsSync(path)) return;
  // A workspace without Git has nothing to commit, so there is nothing to compare later.
  const files = await untrackedFiles(root).catch(() => null);
  if (!files) return;
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(files), { flag: 'wx' });
}

export const clearUntrackedBaseline = (root, input) => rm(untrackedBaselinePath(root, input), { force: true });

// In a batch a ticket's work reaches the shared workspace only through its integration receipt. So a file that lay there when the
// execution started, is unchanged since and is in no receipt of a completed ticket belongs to someone else: another ticket or the user.
function foreignLeftovers(root, input, completed) {
  const planIds = input.context?.plan_ids;
  if (!planIds?.length || !input.execution_id) return () => false;
  const changed = changedSinceBaseline(root, join(root, '.io/runtime/executions', input.execution_id, 'document-baseline.json'));
  if (!changed) return () => false;
  const own = new Set([...changed, ...(completed?.length ? completed : planIds).flatMap((id) => receiptPaths(root, input.context.plan_set_id, id) || [])]);
  return (path) => !own.has(path);
}

export async function assertNewFilesRequested(root, input, paths, completed = null) {
  let baseline;
  try { baseline = new Set(JSON.parse(await readFile(untrackedBaselinePath(root, input), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const foreign = foreignLeftovers(root, input, completed);
  const omitted = (await untrackedFiles(root)).filter((path) => !baseline.has(path) && !foreign(path) && !path.startsWith(`${TICKET_WORKTREE_DIRECTORY}/`) && !paths.some((item) => path === item || path.startsWith(`${item}/`)));
  if (omitted.length) throw Object.assign(new Error(`Commit request omits new files created by this work: ${omitted.map((path) => JSON.stringify(path)).join(', ')}. Add every one this work needs to commit_request.paths. Delete only a file you created yourself that the commit does not need; never delete any other file.`), { omittedFiles: omitted });
}

// A tactical-code commit is found again by its subject (`tactical-code: <plan set>/<ticket>[,<ticket>]`): the files of a
// ticket's earlier commits count for its checklist. A worker's own message is kept as the body when it lacks that subject.
export function ticketCommitSubject(input, result, message) {
  const planSetId = input?.skill === 'tactical-code' ? input.context?.plan_set_id : null;
  if (!planSetId || String(message).startsWith(`tactical-code: ${planSetId}/`)) return message;
  const done = Array.isArray(result?.completed_plan_ids) ? result.completed_plan_ids.filter((id) => typeof id === 'string' && id) : [];
  const ids = done.length ? done : (input.context.plan_ids?.length ? input.context.plan_ids : [input.context.plan_id].filter(Boolean));
  return ids.length ? `tactical-code: ${planSetId}/${ids.join(',')}` : message;
}

// Codex sandbox는 어떤 설정으로도 .git 쓰기를 허용하지 않으므로 구현 커밋은 sandbox 밖의 실행기가 맡는다.
export async function commitStageRequest({ root, rawPath, input, extraPaths = [] }) {
  const envelope = JSON.parse(await readFile(rawPath, 'utf8'));
  const result = envelope.result;
  const request = result?.commit_request;
  if (!request) return null;
  if (typeof request.message !== 'string' || !request.message.trim()) throw new Error('Commit request needs a message');
  if (!Array.isArray(request.paths) || !request.paths.length || !request.paths.every(validPath)) throw new Error('Commit request paths must be workspace-relative source paths');
  for (const path of extraPaths) if (!request.paths.includes(path)) request.paths.push(path);
  if (input) await assertNewFilesRequested(root, input, request.paths, result.completed_plan_ids);
  await git(root, 'add', '--', ...request.paths);
  const staged = (await git(root, 'diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean);
  const unrequested = staged.filter((path) => !request.paths.some((item) => path === item || path.startsWith(`${item}/`)));
  if (unrequested.length) throw new Error(`Index already holds files outside the commit request: ${unrequested.join(', ')}`);
  if (!staged.length) throw new Error('Commit request has no changes to commit');
  const subject = ticketCommitSubject(input, result, request.message);
  await git(root, 'commit', '-m', subject, ...(subject === request.message ? [] : ['-m', request.message]));
  result.commit_sha = await git(root, 'rev-parse', 'HEAD');
  await writeFile(rawPath, JSON.stringify(envelope));
  return result.commit_sha;
}

// A ticket whose work already landed in HEAD is credited by an empty commit that names the commits holding it.
// Refuses when the index holds staged files, so the empty commit never swallows unrelated work.
export async function commitCredit({ root, rawPath, message, body = '', extraPaths = [] }) {
  const envelope = JSON.parse(await readFile(rawPath, 'utf8'));
  if (extraPaths.length) await git(root, 'add', '--', ...extraPaths);
  const staged = (await git(root, 'diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean);
  const unexpected = staged.filter((path) => !extraPaths.some((item) => path === item || path.startsWith(`${item}/`)));
  if (unexpected.length) throw new Error(`Index already holds staged files: ${unexpected.join(', ')}`);
  await git(root, 'commit', '--allow-empty', '-m', message, ...(body ? ['-m', body] : []));
  envelope.result = envelope.result || {};
  envelope.result.commit_sha = await git(root, 'rev-parse', 'HEAD');
  await writeFile(rawPath, JSON.stringify(envelope));
  return envelope.result.commit_sha;
}

// Specs and plans are the review basis of the implementation, so they are committed when the stage that owns them
// completes; reviewers then read them in the history like the code, and no stage or orchestrator stages them by hand.
// Other staged files are left as they are: the commit names only the stage's own paths.
// The requirements stages write the plan set's documents; discover puts the subdomains in the map, bounded-context settles the map and glossary scope,
// and ubiquitous-language settles the glossary. The tactical design stages also write the project's model rows
// (docs/architecture/domain-model.md) and may add terms to the glossary. These documents belong to the project.
const TACTICAL_PROJECT_DOCUMENTS = ['docs/architecture/domain-model.md', 'CONTEXT.md'];
const PROJECT_DOCUMENTS = {
  discover: ['CONTEXT.md', 'CONTEXT-MAP.md'],
  requirements: ['CONTEXT-MAP.md', 'CONTEXT.md'],
  ...Object.fromEntries(TACTICAL_DESIGN_STAGES.map((skill) => [skill, [...TACTICAL_PROJECT_DOCUMENTS, ...(stageCovers(skill, 'context-boundary') ? ['CONTEXT-MAP.md'] : [])]])),
};
// Project documents a stage commits only when it names them as artifacts of its result. The project edits them for its
// own reasons too, so a stage that did not report touching one never sweeps its changes into a commit.
const LISTED_PROJECT_DOCUMENTS = {
  discover: ['CONTEXT-MAP.md'],
  requirements: ['CONTEXT.md'],
  ...Object.fromEntries(TACTICAL_DESIGN_STAGES.map((skill) => [skill, [...TACTICAL_PROJECT_DOCUMENTS, ...(stageCovers(skill, 'context-boundary') ? ['CONTEXT-MAP.md'] : [])]])),
};
const TACTICAL_IMPLEMENTATION_DOCUMENTS = {
  'tactical-technology': (id) => [`docs/implementation/${id}/technology.md`, '.harness/agents/EXEC.md'],
  'tactical-ui': (id) => [`docs/implementation/${id}/ui.md`],
  'frontend-design-brief': (id) => [`docs/implementation/${id}/ui.md`],
  'tactical-api': (id) => [`docs/implementation/${id}/api.md`],
  'tactical-data': (id) => [`docs/implementation/${id}/data.md`],
  // ADR-016 D3c: interface owns the union of its parts' documents.
  interface: (id) => ['technology', 'api', 'data'].map((name) => `docs/implementation/${id}/${name}.md`).concat('.harness/agents/EXEC.md'),
};
const stageDocuments = (skill, id) => TACTICAL_IMPLEMENTATION_DOCUMENTS[skill]?.(id) || [`docs/specs/${id}`, ...(PROJECT_DOCUMENTS[skill] || [])];
const WORKFLOW_DOCUMENTS = {
  ...Object.fromEntries(PRE_SPEC_STAGES.map((skill) => [skill, (id) => stageDocuments(skill, id)])),
  ...TACTICAL_IMPLEMENTATION_DOCUMENTS,
  // Screens an earlier Harness left uncommitted land with the tickets cut from them; to-ticket itself never edits ui.md.
  'to-ticket': (id) => [`docs/plans/${id}`, `docs/implementation/${id}/ui.md`],
  'sync-contracts': () => ['docs/contracts'],
};

// The plan set's tactical design document under its current and its legacy name (see migrateLegacyTacticalDesign).
const tacticalDesignDocuments = (planSetId) => [`docs/specs/${planSetId}/${TACTICAL_DESIGN_DOCUMENT}`, `docs/specs/${planSetId}/${LEGACY_TACTICAL_DESIGN_DOCUMENT}`];
export const isTacticalClassDiagram = (path, planSetId) => {
  const scope = `docs/specs/${planSetId}/diagrams/`;
  return path.startsWith(scope) && /^[a-z0-9]+(?:-[a-z0-9]+)*\.class\.(?:puml|svg)$/.test(path.slice(scope.length));
};
const decisionDocument = /^docs\/adr\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

// A difference from HEAD that was already there when the execution started is not this stage's change.
async function assertFixedInputChangedByExecution(root, input, path) {
  if (!input.execution_id) return;
  const changed = changedSinceBaseline(root, join(root, '.io/runtime/executions', input.execution_id, 'document-baseline.json'));
  if (!changed || changed.includes(path)) return;
  const commit = await git(root, 'log', '-1', '--format=%h "%s"', '--', path);
  throw new Error(`FIXED_INPUT_DRIFT: ${path} already differed from HEAD when ${input.skill} started; last commit ${commit || 'none'}. ${input.skill} did not change it.`);
}

// What Harness committed must be what the workspace holds: a later rewrite would blame the next stage for the difference.
export async function assertCommittedDocumentsCurrent(root, commit) {
  if (!commit) return;
  const files = (await git(root, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit)).split('\0').filter(Boolean);
  if (!files.length) return;
  const differing = (await git(root, 'diff', '--name-only', commit, '--', ...files)).split('\n').filter(Boolean);
  if (differing.length) throw new Error(`COMMITTED_DOCUMENT_DIVERGED: ${differing.join(', ')} differs from commit ${commit.slice(0, 9)}`);
}

export async function assertTacticalRequirementsReadOnly(root, input) {
  const planSetId = input?.context?.plan_set_id;
  if (!TACTICAL_DESIGN_STAGES.includes(input?.skill) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '')) return;
  const requirements = `docs/specs/${planSetId}/requirements.md`;
  const changed = [];
  for (const path of [requirements, `docs/specs/${planSetId}/${REQUIREMENTS_REVIEW_DOCUMENT}`]) {
    if (await git(root, 'status', '--porcelain', '--untracked-files=all', '--', path)) changed.push(path);
  }
  if (!changed.length) return;
  const documents = [];
  for (const path of tacticalDesignDocuments(planSetId)) {
    await assertWorkspaceTarget(root, path);
    documents.push(await git(root, 'show', `HEAD:${path}`).catch(() => ''),
      await readFile(join(root, path), 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error)));
  }
  // An already-started numbered design keeps the deepening behavior of its original workflow.
  if (!documents.some((text) => readContextDesign(text) !== null) && documents.some((text) => Object.keys(sections(text)).length)) return;
  for (const path of changed) await assertFixedInputChangedByExecution(root, input, path);
  throw new Error(`Tactical design reads ${changed.join(', ')} as fixed input. Return the requirement change to requirements; workspace changes were preserved.`);
}

// What a restart of the stage restores. Requirement stages own the whole plan set. A tactical stage owns only the tactical
// design documents: the rules that its iterative deepening added to requirements.md are the user's decisions and stay.
// The legacy name is restored too: a checkpoint from before the runner renamed it holds the document under that name, and
// the rename itself is one of the changes between the checkpoint and HEAD.
export const restartDocuments = (stageId, planSetId) => TACTICAL_DESIGN_STAGES.includes(stageId)
  ? [...tacticalDesignDocuments(planSetId), ...TACTICAL_PROJECT_DOCUMENTS, 'CONTEXT-MAP.md']
  : [...new Set(PRE_SPEC_STAGES.flatMap((skill) => stageDocuments(skill, planSetId)))];

// A plan set that an earlier Harness started keeps its tactical design under the legacy name `domain-model.md`, which a
// user instruction about the `domain-model` stage can be mistaken for. The runner renames it to `tactical-design.md` with
// `git mv` when a tactical stage input is prepared and before the stage runs: the index records the rename, so history
// follows the file, and the next tactical stage commit takes it together with the stage's own edits. Nothing happens
// when the plan set has no legacy document or already has the current one; `docs/architecture/domain-model.md`, the
// project's model index, is never touched.
export async function migrateLegacyTacticalDesign({ root, planSetId }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '')) throw new Error('Invalid plan_set_id');
  const [current, legacy] = tacticalDesignDocuments(planSetId);
  for (const path of [legacy, current]) await assertWorkspaceTarget(root, path);
  const stat = (path) => lstat(join(root, path)).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  const legacyInfo = await stat(legacy);
  if (!legacyInfo || await stat(current)) return null;
  if (!legacyInfo.isFile() || legacyInfo.isSymbolicLink()) throw new Error(`${legacy} must be a regular file`);
  const indexed = async (path) => Boolean(await git(root, 'ls-files', '--', path));
  if (await indexed(legacy) && !await indexed(current)) await git(root, 'mv', '--', legacy, current);
  else {
    // The index does not hold the legacy document in this shape (a restart restored it into the working tree only), so the
    // file moves alone and the stage commit sees the difference from HEAD as it does for any document of the stage.
    await rename(join(root, legacy), join(root, current));
    if (await indexed(legacy)) await git(root, 'rm', '--cached', '--quiet', '--', legacy);
  }
  return { from: legacy, to: current };
}

// Each stage drops the renders of its own diagrams: the requirements flow those of the events, a tactical stage the others.
// A render the stage reported goes too, so that it is never committed; only tracked ones are returned, as removals to commit.
async function dropRenders(root, planSetId, tactical, strategic, artifacts) {
  if (!tactical && !strategic) return [];
  const directory = `docs/specs/${planSetId}/diagrams`;
  const tracked = new Set((await git(root, 'ls-files', '-z', '--', directory)).split('\0').filter(Boolean));
  const own = [...new Set([...tracked, ...artifacts])].filter((path) => path.endsWith('.svg') && path.startsWith(`${directory}/`) && path.startsWith(`${directory}/events/`) === strategic && existsSync(join(root, path.replace(/\.svg$/, '.puml'))));
  for (const path of own) {
    await assertWorkspaceTarget(root, path);
    await rm(join(root, path), { force: true });
  }
  return own.filter((path) => tracked.has(path));
}

export async function commitWorkflowDocuments({ root, input, rawPath, domainPaths = [] }) {
  // The screen stage runs the frontend-design skill, which other stages share: its documents are found by the stage.
  const owner = input?.context?.stage_id === 'frontend-design-brief' ? 'frontend-design-brief' : input?.skill;
  const owned = WORKFLOW_DOCUMENTS[owner];
  const planSetId = input?.context?.plan_set_id;
  if (!owned || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '')) return null;
  await assertTacticalRequirementsReadOnly(root, input);
  const envelope = JSON.parse(await readFile(rawPath, 'utf8'));
  // A tactical stage that stops because a rule it added to requirements.md invalidates an earlier stage commits that rule
  // and its tactical design edits (and the legacy rename) under its own name, so the tree is clean for the restart that
  // reopens the earlier stage and the next requirements commit does not take them under "requirements".
  const tactical = TACTICAL_DESIGN_STAGES.includes(input.skill);
  const deepening = tactical && envelope.status === 'blocked' && envelope.code === 'DEPENDENCY_INCOMPLETE';
  if (envelope.status !== 'completed' && !deepening) return null;
  // The requirements gate rewrites the canonical requirements.md (BIZ render, fixed status). Do it before the commit, so
  // that recording the stage afterwards writes nothing new.
  if (envelope.status === 'completed') {
    const { evaluateRequirementsDocumentGate } = await import('./requirements-document-gate.mjs');
    await evaluateRequirementsDocumentGate({ root, input, envelope });
  }
  if (stageCovers(input.skill, 'requirements-fix') && envelope.status === 'completed') {
    const { recordRequirementIds } = await import('./requirements-id-diff.mjs');
    const read = (name) => readFile(join(root, `docs/specs/${planSetId}/${name}`), 'utf8').catch(() => null);
    const fileText = await read('requirements.md');
    const committed = (name) => git(root, 'show', `HEAD:docs/specs/${planSetId}/${name}`).then((text) => `${text}\n`).catch(() => null);
    // Per-id digests cover the joined content; the file hash stays that of requirements.md, as the review records it.
    await recordRequirementIds({ root, planSetId, text: joinRequirements(fileText, await read(REQUIREMENTS_REVIEW_DOCUMENT)), fileText,
      previous: { fileText: await committed('requirements.md'), review: await committed(REQUIREMENTS_REVIEW_DOCUMENT) } }).catch(() => {});
  }
  const requirements = `docs/specs/${planSetId}/requirements.md`;
  const artifacts = new Set((envelope.result?.artifacts || []).filter((item) => item.base === 'workspace' && typeof item.path === 'string').map((item) => item.path));
  // Review records split out of requirements.md (requirements-review.md) move with it when a render migrates an old plan set.
  const requirementsReview = `docs/specs/${planSetId}/requirements-review.md`;
  const paths = (deepening ? [requirements, requirementsReview, ...tacticalDesignDocuments(planSetId)]
    : tactical ? [requirements, requirementsReview, ...tacticalDesignDocuments(planSetId), ...PROJECT_DOCUMENTS[input.skill]]
      : owned(planSetId)).filter((path) => !LISTED_PROJECT_DOCUMENTS[input.skill]?.includes(path) || artifacts.has(path));
  if (tactical && !deepening) {
    for (const path of artifacts) {
      if (!decisionDocument.test(path) && !(stageCovers(input.skill, 'aggregate-design') && isTacticalClassDiagram(path, planSetId))) continue;
      if (path.endsWith('.svg') && existsSync(join(root, path.replace(/\.svg$/, '.puml')))) continue;
      await assertWorkspaceTarget(root, path);
      if (!(await lstat(join(root, path))).isFile()) throw new Error(`Tactical artifact must be a regular file: ${path}`);
      paths.push(path);
    }
  }
  if (domainPaths.length && await git(root, 'diff', '--cached', '--name-only', '--', ...domainPaths)) {
    throw new Error('Domain sync paths already have staged changes');
  }
  paths.push(...domainPaths);
  // Stakeholder cards the user approved in this plan set are saved by the stage and land with its documents.
  if (envelope.status === 'completed' && stageCovers(input.skill, 'stakeholder-analysis') && input.session_directory) {
    const { committableCardPaths } = await import('../stakeholders/discussion.mjs');
    const analysis = await readFile(join(root, `docs/specs/${planSetId}/stakeholder-analysis.md`), 'utf8').catch(() => '');
    paths.push(...await committableCardPaths(root, analysis, join(input.session_directory, 'runtime/stakeholders', planSetId, 'cards.json')));
  }
  // The per-business reading view is generated from these documents, so it lands in the same commit.
  if (envelope.status === 'completed' && (tactical || input.skill === 'interface' || stageCovers(input.skill, 'requirements-fix'))) {
    // A reading view is a convenience: a generator failure warns and never fails the stage's commit.
    try {
      const { writeBizView } = await import('./biz-view.mjs');
      const view = writeBizView(root, planSetId);
      paths.push(...[...view.files, ...view.removed].filter((path) => !paths.some((item) => path.startsWith(`${item}/`))));
    } catch (error) { process.stderr.write(`Harness: the business reading view was not regenerated: ${error.message}\n`); }
  }
  // Only the .puml is kept: a picture an earlier Harness committed beside it stays as it was drawn while its source moves on.
  if (envelope.status === 'completed') paths.push(...(await dropRenders(root, planSetId, tactical, stageCovers(input.skill, 'requirements-fix') || stageCovers(input.skill, 'event-storming'), artifacts)).filter((path) => !paths.some((item) => path.startsWith(`${item}/`))));
  const changed = (await git(root, 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...paths)).split('\0').filter(Boolean);
  if (!changed.length) return null;
  // `present` is staged as the working tree has it. A document that already left both the working tree and the index (the
  // legacy name after the runner renamed it) is only in HEAD: it is not staged again but still belongs to the commit.
  const present = [];
  const departed = [];
  for (const path of paths) {
    if (existsSync(join(root, path)) || await git(root, 'ls-files', '--', path)) present.push(path);
    else if (await git(root, 'ls-tree', '--name-only', 'HEAD', '--', path)) departed.push(path);
  }
  try {
    if (present.length) await git(root, 'add', '-A', '--', ...present);
    // A pathspec commit takes only these documents; anything else in the index stays staged for its owner.
    await git(root, 'commit', '-m', `${owner}: ${planSetId}`, '--', ...present, ...departed);
  } catch (error) {
    if (domainPaths.length) await git(root, 'reset', '-q', 'HEAD', '--', ...domainPaths);
    throw error;
  }
  return git(root, 'rev-parse', 'HEAD');
}
