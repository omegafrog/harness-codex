import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile, lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { readStageDocument, resolveStageDocument } from './stage-documents.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { canonicalStageId } from './worktree-stages.mjs';
import { publicationDone } from './runner-publication.mjs';
import { readContextDesign, clean, names } from './domain-model-gate.mjs';
import { checklistBlock } from './stage-references.mjs';

const exec = promisify(execFile);
const digest = (v) => createHash('sha256').update(v).digest('hex');
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function sourceHash(root, path) {
  const target = join(root, path);
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) return digest(`symlink:${await readlink(target)}`);
    if (info.isDirectory()) {
      const top = (await exec('git', ['rev-parse', '--show-toplevel'], { cwd: target })).stdout.trim();
      if (await realpath(top) !== await realpath(target)) throw new Error(`Submodule ${path} is not initialized; initialize it before tactical contract review`);
      const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: target })).stdout.trim();
      const changes = (await exec('git', ['diff', '--binary', 'HEAD', '--'], { cwd: target, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })).stdout;
      const status = (await exec('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: target, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })).stdout;
      const untracked = (await exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: target, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })).stdout.toString().split('\0').filter(Boolean).sort();
      const extra = [];
      for (const name of untracked) extra.push([name, await sourceHash(target, name)]);
      const staged = (await exec('git', ['ls-files', '--stage', '-z'], { cwd: target, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })).stdout.toString().split('\0');
      const nested = staged.filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1)).sort();
      for (const name of nested) extra.push([name, await sourceHash(target, name)]);
      return digest(JSON.stringify([head, digest(changes), digest(status), extra]));
    }
    if (!info.isFile()) throw new Error(`Unsupported source file for tactical contract review: ${path}`);
    return digest(await readFile(target));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    throw new Error(`Cannot snapshot source ${path} for tactical contract review: ${error.message}`);
  }
}

// Bind the review to effective design documents and actual checked-out source bytes, including untracked source.
// Documentation and Harness runtime are excluded from the source set; design documents are hashed separately.
export function tacticalContractDocuments(planSetId) {
  if (!ID.test(planSetId || '')) throw new Error('Invalid plan set for tactical contract review');
  return [`docs/specs/${planSetId}/requirements.md`, `docs/specs/${planSetId}/tactical-design.md`, `docs/specs/${planSetId}/domain-model.md`, `docs/implementation/${planSetId}/technology.md`, `docs/implementation/${planSetId}/api.md`, `docs/implementation/${planSetId}/data.md`, `docs/implementation/${planSetId}/ui.md`, `docs/implementation/${planSetId}/ui-handoff.md`, 'CONTEXT.md', 'CONTEXT-MAP.md'];
}

// The absolute file each reviewed document is read from (the draft when the execution has one, else the canonical file).
// Only documents that exist are listed, so a reviewer never reports an absent legacy one. The snapshot still hashes the full list.
// A reviewer handed these paths reads the bytes the snapshot hashes.
// Mode `design` (a tactical-design execution) reads only the documents that stage owns; later documents exist on a reopen but are stale.
const DESIGN_OWNERS = ['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary'];
export function tacticalDesignReviewDocuments(planSetId) {
  return tacticalContractDocuments(planSetId).filter((path) => !/^docs\/implementation\//.test(path));
}

export async function tacticalContractReviewDocuments({ root, planSetId, executionId, mode = 'interface' }) {
  const documents = {};
  for (const path of mode === 'design' ? tacticalDesignReviewDocuments(planSetId) : tacticalContractDocuments(planSetId)) {
    const file = await resolveStageDocument(root, path, executionId);
    if (file !== null && await lstat(file).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; })) documents[path] = file;
  }
  return documents;
}

export async function tacticalContractSnapshot(args) {
  return digest(JSON.stringify(await tacticalContractHashes(args)));
}

// The per-path hashes behind the snapshot digest.
const SHA256 = /^(?:sha256:)?[0-9a-f]{64}$/;

async function tacticalContractHashes({ root, planSetId, executionId = null, mode = 'interface', includeFrontendBrief = true }) {
  const docs = mode === 'design' ? tacticalDesignReviewDocuments(planSetId) : tacticalContractDocuments(planSetId);
  const hashes = {};
  for (const path of docs) {
    const content = await readStageDocument(root, path, executionId);
    hashes[path] = content === null ? null : digest(content);
  }
  const load = async (name) => readFile(sessionOutputPath(root, `runtime/orchestrator/${name}`, { create: false }), 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error; });
  const workflow = await load('workflow.json');
  const state = workflow?.state || (workflow?.stages && !Array.isArray(workflow.stages) ? workflow : null) || await load('state.json');
  const ui = state?.stages?.['interface'];
  // During an interface review its result has not been recorded yet. Hash the same
  // brief from the execution input that the completed interface will later return.
  if (includeFrontendBrief && mode === 'interface' && executionId) {
    const { findExecutionInput } = await import('./execution-input.mjs');
    const input = (await findExecutionInput(root, executionId).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }))?.input;
    const { assertWorkspaceTarget } = await import('../eval/case-workspace.mjs');
    for (const artifact of input?.input_refs || []) if (artifact.kind === 'frontend_design_brief' && ['session', 'control_session'].includes(artifact.base)) {
      const directory = artifact.base === 'control_session' ? input.context?.control_session_directory : input.session_directory;
      if (!directory) throw new Error('Frontend design brief has no session directory');
      await assertWorkspaceTarget(directory, artifact.path);
      hashes[`ui:${artifact.path}`] = digest(await readFile(join(directory, artifact.path)));
    }
  }
  if (includeFrontendBrief && ui?.result_ref) {
    const { readSkillSessionJson, resolveSkillSession } = await import('./stage-runtime.mjs');
    const { assertWorkspaceTarget } = await import('../eval/case-workspace.mjs');
    const directory = await resolveSkillSession(root, ui.result_session_directory || null);
    const result = await readSkillSessionJson({ root, session_directory: directory, path: ui.result_ref });
    for (const artifact of result.artifacts || []) if (artifact.base === 'session' && artifact.kind === 'frontend_design_brief') {
      await assertWorkspaceTarget(directory, artifact.path);
      hashes[`ui:${artifact.path}`] = digest(await readFile(join(directory, artifact.path)));
    }
  }
  const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  const files = [...new Set(stdout.toString().split('\0').filter(Boolean))].filter((path) => (!/^(?:docs|\.harness|\.codex|\.claude|\.io)\//.test(path) || /^docs\/adr\//.test(path)) && !['CONTEXT.md', 'CONTEXT-MAP.md'].includes(path)).sort();
  // Bound concurrent file reads without weakening snapshot freshness or changing map order.
  // Recompute at each check; a file can change between independent reviewer events.
  const concurrency = 8;
  for (let index = 0; index < files.length; index += concurrency) {
    const batch = files.slice(index, index + concurrency);
    const digests = await Promise.all(batch.map((path) => sourceHash(root, path)));
    for (const [offset, path] of batch.entries()) hashes[`source:${path}`] = digests[offset];
  }
  return hashes;
}

const snapshotMapPath = (executionId, snapshot) => `runtime/executions/${executionId}/review-snapshots/${snapshot}.json`;

// Documents that the execution currently reads from its own drafts (including drafted deletions) rather than the workspace.
async function draftedDocuments(root, hashes, executionId) {
  const own = join(root, '.io/runtime/executions', executionId, '/');
  const drafted = [];
  for (const path of Object.keys(hashes).filter((key) => !/^(?:source|ui):/.test(key))) {
    const file = await resolveStageDocument(root, path, executionId);
    if (file === null || file.startsWith(own)) drafted.push(path);
  }
  return drafted;
}

// The reviewer's snapshot digest, with its per-path map kept in the execution directory so a later rejection can name paths.
export async function recordTacticalContractSnapshot({ root, planSetId, executionId, mode = 'interface', session = null }) {
  const hashes = await tacticalContractHashes({ root, planSetId, executionId, mode });
  const snapshot = digest(JSON.stringify(hashes));
  const relative = snapshotMapPath(executionId, snapshot);
  if (session) await (await import('../eval/case-workspace.mjs')).assertWorkspaceTarget(session, relative);
  const target = session ? join(session, relative) : sessionOutputPath(root, relative);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, `${JSON.stringify({ hashes, drafts: await draftedDocuments(root, hashes, executionId) })}\n`, { mode: 0o600 });
  return snapshot;
}

const PATHS_PER_GROUP = 20;

// Explains a rejection only; the freshness decision compares the digests. `current` is a hash map or a recorded snapshot digest.
async function changedPathsNote({ root, executionId, reviewed, current }) {
  const load = (snapshot) => /^[a-f0-9]{64}$/.test(snapshot || '') ? readFile(sessionOutputPath(root, snapshotMapPath(executionId, snapshot), { create: false }), 'utf8').then(JSON.parse).catch(() => null) : null;
  const before = await load(reviewed);
  const after = typeof current === 'string' ? await load(current) : { hashes: current, drafts: await draftedDocuments(root, current, executionId) };
  if (!before || !after) return ' Changed paths are unavailable: no per-path map was recorded for the reviewed snapshot.';
  const drafts = new Set([...before.drafts, ...after.drafts]);
  const groups = { "this execution's drafts": [], source: [], 'other stage documents': [] };
  for (const key of [...new Set([...Object.keys(before.hashes), ...Object.keys(after.hashes)])].sort()) {
    if (before.hashes[key] === after.hashes[key]) continue;
    if (key.startsWith('source:')) groups.source.push(key.slice(7));
    else if (key.startsWith('ui:')) groups["this execution's drafts"].push(key.slice(3));
    else groups[drafts.has(key) ? "this execution's drafts" : 'other stage documents'].push(key);
  }
  const listed = Object.entries(groups).filter(([, paths]) => paths.length).map(([name, paths]) => `${name}: ${paths.slice(0, PATHS_PER_GROUP).join(', ')}${paths.length > PATHS_PER_GROUP ? ` (+${paths.length - PATHS_PER_GROUP} more)` : ''}`);
  return ` Changed paths - ${listed.join('; ')}.`;
}

// The rejection text for a reviewer binding that failed (UNVERIFIED) or no longer matches the inputs (STALE).
export async function reviewerSnapshotNote({ root, executionId, start, stop, current = null }) {
  if (current) return changedPathsNote({ root, executionId, reviewed: stop.contract_snapshot, current });
  if (start?.contract_snapshot && stop.contract_snapshot && start.contract_snapshot !== stop.contract_snapshot) return changedPathsNote({ root, executionId, reviewed: start.contract_snapshot, current: stop.contract_snapshot });
  return ' No changed path was detected; the reviewer session, freshness or provenance check failed.';
}

export async function reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed }) {
  const hashes = await tacticalContractHashes({ root, planSetId, executionId: draft ? executionId : null, mode });
  return { fresh: digest(JSON.stringify(hashes)) === reviewed, hashes };
}

// Only a fresh review of byte-identical previously approved inputs may reuse the
// prior answer. Legacy reviews omitted the brief, so compare its artifact separately.
export async function unchangedDesignRecheck({ root, planSetId, source }) {
  const prior = source?.attempts?.at(-1);
  if (prior?.status !== 'completed' || prior.code !== 'OK' || !prior.finished_at || !prior.result_ref || !source.result_ref || !source.started_at) return null;
  const read = async (path) => JSON.parse(await readFile(sessionOutputPath(root, path, { create: false }), 'utf8'));
  try {
    const feedback = await read(`runtime/executions/${source.execution_id}/feedback.json`);
    if (feedback.feedback !== 'The design-freeze check found that the independently reviewed design or source no longer matches. Recheck the current inputs and obtain a fresh independent review before approval.') return null;
    const oldResult = await read(prior.result_ref), newResult = await read(source.result_ref);
    const briefs = (result) => (result.artifacts || []).filter((a) => a.base === 'session' && a.kind === 'frontend_design_brief').map(({ path, sha256 }) => ({ path, sha256 }));
    const oldBriefs = briefs(oldResult), newBriefs = briefs(newResult);
    if (oldBriefs.length !== 1 || JSON.stringify(oldBriefs) !== JSON.stringify(newBriefs) || !/^[a-f0-9]{64}$/.test(oldBriefs[0].sha256 || '')) return null;
    if (digest(await readFile(sessionOutputPath(root, oldBriefs[0].path, { create: false }))) !== oldBriefs[0].sha256) return null;
    const events = (await readFile(sessionOutputPath(root, `runtime/executions/${prior.execution_id}/subagents.jsonl`, { create: false }), 'utf8')).trim().split('\n').map(JSON.parse).filter((e) => e.agent_type === 'tactical_contract_reviewer');
    const stop = events.findLast((e) => e.event === 'SubagentStop');
    const start = events.findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop?.agent_id);
    if (!start || !stop || !stop.provenance_verified || start.forked || stop.forked || !start.session_id || start.session_id !== stop.session_id || start.contract_snapshot !== stop.contract_snapshot || JSON.parse(stop.result).verdict !== 'pass') return null;
    const current = await tacticalContractSnapshot({ root, planSetId, includeFrontendBrief: false });
    if (current !== stop.contract_snapshot) return null;
    return { since: prior.finished_at, until: source.started_at };
  } catch { return null; }
}

// The marker distinguishes executions prepared before this review existed from new reviewed designs.
export async function assertCurrentTacticalContractReview({ root, state, planSetId }) {
  const id = state?.stages?.['interface']?.execution_id;
  if (!id || !planSetId) return;
  // Once the reviewed plans are published, implementation necessarily changes source. Ordinary plan resumes do not
  // invalidate that historical design approval. A reopened design marks publication stale, which re-enables the check.
  if (publicationDone(state?.stages)) return;
  const { findExecutionInput } = await import('./execution-input.mjs');
  const found = await findExecutionInput(root, id).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!found?.input.context?.tactical_contract_review_required) return;
  // A reopened stage after publication still sees the runner's own ticket commits; only those do not count as drift.
  const review = await tacticalContractReview({ root, planSetId, executionId: id, draft: false, implementedState: state });
  if (!review.ok) throw new Error(`DESIGN_NOT_FROZEN: ${review.message}`);
}

// True when every difference from the reviewed snapshot is a source path whose content went from the reviewed bytes to
// the current bytes through credited tactical-code commits only. Any other edit breaks that chain.
export async function onlyImplementationChanges({ root, planSetId, executionId, state, reviewed, current }) {
  if (!SHA256.test(reviewed || '')) return false;
  const file = sessionOutputPath(root, `runtime/executions/${executionId}/review-snapshots/${reviewed}.json`, { create: false });
  const recorded = await readFile(file, 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!recorded?.hashes) return false;
  const changed = [...new Set([...Object.keys(recorded.hashes), ...Object.keys(current)])].filter((key) => (recorded.hashes[key] ?? null) !== (current[key] ?? null));
  if (!changed.length || !changed.every((key) => key.startsWith('source:'))) return false;
  const { implementationCommits } = await import('./tactical-tickets.mjs');
  const commits = await implementationCommits({ root, planSetId, state });
  if (!commits.length) return false;
  const git = async (...args) => (await exec('git', args, { cwd: root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout;
  const ordered = String(await git('rev-list', '--topo-order', '--reverse', 'HEAD')).split('\n').filter((sha) => commits.includes(sha));
  const at = async (revision, path) => {
    const entry = String(await git('ls-tree', revision, '--', path));
    if (!entry) return null;
    const [mode, type, object] = entry.split(/\s+/);
    if (type !== 'blob') return undefined;
    const bytes = await git('cat-file', 'blob', object);
    return digest(mode === '120000' ? `symlink:${bytes}` : bytes);
  };
  for (const key of changed) {
    const path = key.slice('source:'.length);
    let hash = recorded.hashes[key] ?? null;
    for (const sha of ordered) if (await at(`${sha}^`, path) === hash) hash = await at(sha, path);
    if (hash !== (current[key] ?? null)) return false;
  }
  return true;
}

export async function tacticalContractReview({ root, planSetId, executionId, draft = true, implementedState = null }) {
  const fail = (message, reason = 'INVALID', findings = []) => ({ ok: false, message, reason, findings });
  if (!ID.test(executionId || '')) return fail('The tactical contract review execution is missing.');
  const path = sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false });
  const log = await readFile(path, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const events = log.split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.agent_type === 'tactical_contract_reviewer');
  const stopIndex = events.findLastIndex((e) => e.event === 'SubagentStop');
  const stop = events[stopIndex];
  if (!stop) return fail(`Run a fresh independent tactical_contract_reviewer before completing this stage. harness-contract-review.mjs is not the tactical review path.`, 'MISSING');
  const start = events.slice(0, stopIndex).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  const { review, unresolvedFindings, problem, reason } = checkReview({ start, stop, ledger, mode });
  if (reason === 'UNVERIFIED') return fail(`${problem}${await reviewerSnapshotNote({ root, executionId, start, stop })}`, reason);
  if (reason === 'INVALID') return fail(problem, reason);
  const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed: stop.contract_snapshot });
  if (reason) return fail(problem, reason);
  if (!fresh && !(implementedState && await onlyImplementationChanges({ root, planSetId, executionId, state: implementedState, reviewed: stop.contract_snapshot, current: hashes }))) return fail(`The design or source changed after the independent review; run it again before approval.${await reviewerSnapshotNote({ root, executionId, stop, current: hashes })}`, 'STALE');
  // Scope records are advisory only: the snapshot freshness check remains the hard gate.
  // Design and interface reviews keep independent records because they review different document sets.
  await recordReview({ root, planSetId, executionId, draft, mode, stop, review }).catch(() => {});
  if (review.verdict !== 'pass') return { ...fail(`Independent review found unresolved implementation contracts: ${JSON.stringify(unresolvedFindings)}`, 'REVISE', unresolvedFindings), followups: review.findings.filter((finding) => findingCategory(finding) === 'nonblocking') };
  return { ok: true, reason: 'PASS', findings: review.findings.filter((finding) => findingCategory(finding) === 'nonblocking') };
}

// The one validation of a reviewer result, shared by the finish gate and the record written when the reviewer stops.
// Returns the parsed review, or `problem` with its `reason`. Snapshot freshness is checked by the gate only.
function checkReview({ start, stop, ledger, mode }) {
  const bad = (problem, reason = 'INVALID') => ({ problem, reason });
  if (!start || !start.agent_id || !start.session_id || start.session_id !== stop.session_id || start.forked || stop.forked || stop.provenance_verified !== true || !start.contract_snapshot || start.contract_snapshot !== stop.contract_snapshot) return bad('The independent reviewer was not fresh or the reviewed design/source changed during review; run it again.', 'UNVERIFIED');
  let review; try { review = JSON.parse(stop.result); } catch { return bad('The independent reviewer returned invalid JSON; run it again.'); }
  // Executions prepared before the coverage ledger keep the two-key shape.
  const legacyLedger = ledger && !Array.isArray(start.requirement_ids);
  const owners = new Set(mode === 'design' ? DESIGN_OWNERS : ['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface']);
  if (!review || Object.keys(review).sort().join(',') !== (ledger ? legacyLedger ? 'checked,findings,verdict' : 'checked,findings,traces,verdict' : 'findings,verdict') || !['pass', 'revise'].includes(review.verdict) || !Array.isArray(review.findings) || review.findings.some((finding) => !validTacticalFinding(finding, owners))) return bad('The independent reviewer returned an invalid verdict; run it again.');
  const unresolvedFindings = review.findings.filter((finding) => findingCategory(finding) !== 'nonblocking');
  if ((review.verdict === 'pass' && unresolvedFindings.length) || (review.verdict === 'revise' && !unresolvedFindings.length)) return bad('The independent reviewer returned a verdict inconsistent with its blocking or needs-verification findings.');
  const incomplete = ledger ? ledgerProblem(review, start) : null;
  if (incomplete) return bad(`The reviewer's coverage ledger is incomplete: ${incomplete} Run a fresh reviewer again.`, 'INCOMPLETE');
  return { review, unresolvedFindings };
}

// Scope records are advisory only: the snapshot freshness check remains the hard gate.
// Design and interface reviews keep independent records because they review different document sets.
async function recordReview({ root, planSetId, executionId, draft, mode, stop, review }) {
  const at = stop.timestamp || stop.recorded_at || new Date().toISOString();
  const common = { root, planSetId, contractSnapshot: stop.contract_snapshot, verdict: review.verdict, findings: review.findings, at };
  if (mode === 'design') await recordTacticalDesignReview({ ...common, executionId, reviewId: `${stop.agent_id}:${stop.session_id}:${digest(stop.result)}` });
  else await recordTacticalReviewSections({ ...common, executionId: draft ? executionId : null, snapshotExecutionId: executionId });
}

// Called when the reviewer stops, so a review is remembered even if the execution never reaches its finish gate.
// An invalid or incomplete review writes nothing.
export async function recordTacticalReviewOnStop({ root, executionId, start, stop }) {
  const { ledger, mode, planSetId } = await executionReviewInfo(root, executionId);
  if (!planSetId) return;
  const { review, problem } = checkReview({ start, stop, ledger, mode });
  if (!problem) await recordReview({ root, planSetId, executionId, draft: true, mode, stop, review });
}

function findingCategory(finding) { return finding?.category || 'blocking'; }
function validTacticalFinding(finding, owners) {
  if (!finding || typeof finding.owner_stage !== 'string' || !(owners.has(finding.owner_stage) || owners.has(canonicalStageId(finding.owner_stage)))) return false;
  const keys = Object.keys(finding).sort().join(',');
  // Old execution results remain blocking by definition; a legacy finding can never be silently reclassified.
  if (keys === 'dependency_gap,owner_stage') return typeof finding.dependency_gap === 'string' && Boolean(finding.dependency_gap.trim());
  if (keys !== 'category,evidence,owner_stage,rationale,summary' || !['blocking', 'needs_verification', 'nonblocking'].includes(finding.category)) return false;
  return ['evidence', 'rationale', 'summary'].every((key) => typeof finding[key] === 'string' && finding[key].trim().length > 0);
}

async function executionReviewInfo(root, executionId) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const found = await findExecutionInput(root, executionId).catch(() => null);
  return { ledger: found?.input.context?.tactical_contract_review_ledger === true, mode: found?.input.skill === 'tactical-design' ? 'design' : 'interface', planSetId: found?.input.context?.plan_set_id };
}

// Returns a message naming what is wrong with the `checked` ledger, or null when it is complete and consistent with the verdict.
function ledgerProblem(review, start) {
  const required = Array.isArray(start.required_ids) ? start.required_ids : [];
  const unchangeable = new Set(start.scope_mode === 'incremental' && Array.isArray(start.unchangeable_ids) ? start.unchangeable_ids : []);
  if (!Array.isArray(review.checked)) return 'checked must be an array.';
  const byId = new Map();
  const invalid = [];
  for (const entry of review.checked) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'id,result' || typeof entry.id !== 'string' || !['ok', 'gap', 'unchanged'].includes(entry.result) || (entry.result === 'unchanged' && !unchangeable.has(entry.id))) invalid.push(entry?.id ?? JSON.stringify(entry));
    else byId.set(entry.id, entry.result);
  }
  if (invalid.length) return `invalid result for ${invalid.join(', ')} ('unchanged' only for ids of unchanged sections in an incremental review).`;
  const missing = required.filter((id) => !byId.has(id));
  if (missing.length) return `missing ids ${missing.join(', ')}.`;
  const gaps = [...byId.values()].includes('gap');
  if (review.verdict === 'pass' && gaps) return 'verdict pass while an id is marked gap.';
  if (review.verdict === 'revise' && !gaps) return 'verdict revise while no id is marked gap.';
  if (!Array.isArray(start.requirement_ids)) return null; // Legacy ledger admission had no requirement_ids or trace contract.
  const requiredRequirements = start.requirement_ids;
  if (!Array.isArray(review.traces)) return 'traces must be an array with one end-to-end path per required requirement.';
  const traces = new Map();
  for (const trace of review.traces) {
    if (!trace || Object.keys(trace).sort().join(',') !== 'evidence,path,requirement_id'
      || typeof trace.requirement_id !== 'string' || typeof trace.path !== 'string' || !trace.path.trim()
      || typeof trace.evidence !== 'string' || !trace.evidence.trim()) return 'each trace needs requirement_id, path and evidence.';
    traces.set(trace.requirement_id, trace);
  }
  const missingTraces = requiredRequirements.filter((id) => !traces.has(id));
  if (missingTraces.length) return `missing end-to-end traces for ${missingTraces.join(', ')}.`;
  // An incremental review requires only the affected traces; others are accepted when requirements.md has the id.
  const known = Array.isArray(start.known_requirement_ids) ? start.known_requirement_ids : requiredRequirements;
  const extraTraces = [...traces.keys()].filter((id) => !requiredRequirements.includes(id) && !known.includes(id));
  if (extraTraces.length) return `traces contain unknown requirement ids ${extraTraces.join(', ')}.`;
  if (review.verdict === 'pass' && [...traces.values()].some((trace) => /(?:missing|gap|unknown|미정|누락|끊김)/i.test(trace.path))) return 'verdict pass while a trace describes an incomplete path.';
  return null;
}

// What Harness hands the reviewer at start, independent of the caller's prompt: documents, scope, every id it must mark, and the output shape.
const CODE_RESEARCH_ITEM = 3000, CODE_RESEARCH_TOTAL = 12000;
// Recorded results of this execution's code_researcher subagents, newest first and bounded. Unverified hints only; never throws.
export async function codeResearchHints({ root, executionId }) {
  try {
    const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8');
    const results = [];
    for (const line of log.split('\n').filter(Boolean).reverse()) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e?.agent_type === 'code_researcher' && e.event === 'SubagentStop' && typeof e.result === 'string' && e.result.trim()) results.push(e.result.trim());
    }
    const out = []; let left = CODE_RESEARCH_TOTAL;
    for (const r of results) {
      if (left <= 0) break;
      const t = r.slice(0, Math.min(CODE_RESEARCH_ITEM, left));
      out.push(t.length < r.length ? `${t}...[truncated]` : t); left -= t.length;
    }
    return out;
  } catch { return []; }
}

export async function tacticalReviewAssignment({ root, planSetId, executionId, mode = 'interface' }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode });
  const { scope, affected } = mode === 'design'
    ? await designScope({ root, planSetId, executionId }).catch(() => ({ scope: fullDesignScope(), affected: null }))
    : await interfaceScope({ root, planSetId, executionId }).catch(() => ({ scope: fullScope(), affected: null }));
  const incremental = isIncremental(scope);
  const text = await readStageDocument(root, `docs/specs/${planSetId}/tactical-design.md`, executionId);
  const requirements = await readStageDocument(root, `docs/specs/${planSetId}/requirements.md`, executionId);
  const known_requirement_ids = bizIds(requirements);
  const requirement_ids = incremental && affected ? known_requirement_ids.filter((id) => affected.includes(id)) : known_requirement_ids;
  const required = [], unchangeable = [];
  for (const context of (text === null ? null : readContextDesign(text)) || []) {
    const section = `tactical-design.md: BC ${context.id}`;
    const stable = incremental && !scope.changed_sections.includes(section);
    const ids = [...context.application.map((row) => clean(row['AS'])), ...context.interfaces.flatMap((row) => names(row['인터페이스']))].filter(Boolean);
    for (const id of ids) { required.push(id); if (stable) unchangeable.push(id); }
  }
  const previous = scope.previous_findings.map((_, index) => `P${index + 1}`);
  const required_ids = [...new Set([...required, ...previous])];
  const contract = mode === 'design' ? TACTICAL_DESIGN_REVIEW_OUTPUT_CONTRACT : TACTICAL_REVIEW_OUTPUT_CONTRACT;
  const output_contract = incremental ? incrementalContract(contract) : contract;
  const checklist = checklistBlock(root, mode === 'design' ? 'tactical-design' : 'interface').join('\n');
  const code_research = await codeResearchHints({ root, executionId });
  return { documents, scope, required_ids, unchangeable_ids: [...new Set(unchangeable)], requirement_ids, known_requirement_ids, checklist, output_contract, ...(code_research.length ? { code_research } : {}) };
}

export const TACTICAL_REVIEW_OUTPUT_CONTRACT = 'Reply with exactly one JSON object as your final message, no prose, no code fence: {"verdict":"pass"|"revise","findings":[{"category":"blocking"|"needs_verification"|"nonblocking","owner_stage":"<one of: requirements, domain-model, aggregate-design, application-service, context-boundary, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data, interface>","summary":"<finding or follow-up in Korean>","evidence":"<source path and exact section/symbol; state what was and was not verified>","rationale":"<why this category is correct and its consequence>"}],"checked":[{"id":"<required id>","result":"ok"|"gap"|"unchanged"}],"traces":[{"requirement_id":"<required BIZ id>","path":"<requirement -> AS/caller -> port/provider -> persistence or delivered result>","evidence":"<short exact document/code path and anchor>"}]}. checked has exactly one entry per required id; traces has exactly one grounded end-to-end path per required requirement_id. Do not stop at the first gap: inspect every requirement and every AS/port and connect each requirement to its caller, provider and persisted/delivered outcome. Cite exact document sections and source symbols; unknown facts stay unknown and require needs_verification with checked result gap. A blocking finding is a confirmed contract violation. A needs_verification finding means required behavior cannot yet be established and always blocks completion. A nonblocking finding is a follow-up not required by the approved contract; explain why it does not block and do not mark its required id gap. Verdict revise is required when any blocking or needs_verification finding exists or any id is gap. Verdict pass is allowed only with no gap, complete traces and nonblocking findings only. "unchanged" is allowed only in an incremental review for ids of sections outside changed_sections, never for previous findings. Do not add any other keys.';

export const TACTICAL_DESIGN_REVIEW_OUTPUT_CONTRACT = TACTICAL_REVIEW_OUTPUT_CONTRACT
  .replace('<one of: requirements, domain-model, aggregate-design, application-service, context-boundary, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data, interface>', `<one of: ${DESIGN_OWNERS.join(', ')}>`)
  .replace(' "unchanged" is allowed only in an incremental review for ids of sections outside changed_sections, never for previous findings.', ' In design review, do not use "unchanged".');

const FULL_SWEEP = 'Do not stop at the first gap: inspect every requirement and every AS/port and connect each requirement to its caller, provider and persisted/delivered outcome.';
const UNCHANGED_RULE = ' "unchanged" is allowed only in an incremental review for ids of sections outside changed_sections, never for previous findings.';
const incrementalContract = (contract) => contract
  .replace(FULL_SWEEP, 'This is an incremental review: inspect only the previous findings, the changed sections and their downstream impact, and connect each required requirement to its caller, provider and persisted/delivered outcome. An extra trace is accepted only for a BIZ id in requirements.md.')
  .replace(' In design review, do not use "unchanged".', UNCHANGED_RULE);
const isIncremental = (scope) => scope.mode === 'incremental' || scope.review_mode === 'incremental';
const bizIds = (text) => [...new Set(String(text || '').match(/\bBIZ-\d{2}\b/g) || [])].sort();

export function tacticalReviewAssignmentText(assignment, path) {
  const incremental = isIncremental(assignment.scope);
  const incrementalNote = incremental
    ? 'This review is incremental: check only the changed parts. Re-check each previous finding, read the changed_sections and follow their downstream impact. Do not re-read or re-research unchanged source or unchanged sections; mark their ids "unchanged".'
    : '';
  const designFollowup = assignment.scope.mode === 'design' && assignment.scope.previous_findings?.length
    ? 'For every prior finding, explicitly re-check whether it is resolved against current documents and changed downstream impact. If it remains, investigate the premise behind the earlier finding and the attempted correction; state the evidence and why the prior approach did not resolve it. Do not treat repetition as proof that the finding is invalid.'
      + (incremental ? '' : ' Also inspect the complete current design for newly discovered serious gaps, including outside changed_sections.')
    : '';
  const research = assignment.code_research?.length
    ? `code_research (the stage worker's code_researcher results, newest first; UNVERIFIED hints to spot-check by searching the code yourself, never proof):\n${assignment.code_research.map((r, i) => `[${i + 1}] ${r}`).join('\n')}\n`
    : '';
  return `Harness assignment for this tactical_contract_reviewer (it wins over the caller's prompt; also saved at ${path}).\nread these draft documents: ${JSON.stringify(assignment.documents)}\nscope: ${JSON.stringify(assignment.scope)}\nrequired_ids (one checked entry each): ${JSON.stringify(assignment.required_ids)}\nrequirement_ids (one end-to-end trace each): ${JSON.stringify(assignment.requirement_ids || [])}\nunchanged is allowed only for: ${JSON.stringify(incremental ? assignment.unchangeable_ids : [])}\n${incrementalNote}\n${designFollowup}\n${research}${assignment.checklist ? `${assignment.checklist}\n` : ''}${assignment.output_contract}`;
}

// The findings of the latest independent review of an execution, without the freshness checks: the runner uses them only to
// tell a reopened owner which later owners also have a gap. Empty when no reviewer result or no parsable findings exist.
export async function tacticalContractFindings({ root, executionId }) {
  if (!ID.test(executionId || '')) return [];
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const stop = log.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((e) => e?.agent_type === 'tactical_contract_reviewer' && e.event === 'SubagentStop').at(-1);
  try {
    const findings = JSON.parse(stop?.result).findings;
    return Array.isArray(findings) ? findings.filter((finding) => ['blocking', 'needs_verification'].includes(findingCategory(finding)) && typeof finding?.owner_stage === 'string' && (typeof finding.dependency_gap === 'string' && finding.dependency_gap.trim() || typeof finding.summary === 'string' && finding.summary.trim())).map((finding) => ({ ...finding, dependency_gap: finding.dependency_gap || finding.summary })) : [];
  } catch { return []; }
}

// ---- Incremental review scope (advisory; the snapshot freshness check above is the only gate) ----

const SECTION_DOCUMENTS = (planSetId) => ({ tactical_design: `docs/specs/${planSetId}/tactical-design.md`, domain_model: `docs/specs/${planSetId}/domain-model.md`, api: `docs/implementation/${planSetId}/api.md`, data: `docs/implementation/${planSetId}/data.md`, ui: `docs/implementation/${planSetId}/ui.md`, ui_handoff: `docs/implementation/${planSetId}/ui-handoff.md` });
const REQUIREMENTS = (planSetId) => `docs/specs/${planSetId}/requirements.md`;
const recordPath = (root, planSetId) => sessionOutputPath(root, `runtime/tactical-contract-review/${planSetId}.json`);
const designRecordPath = (root, planSetId, executionId) => sessionOutputPath(root, `runtime/tactical-contract-review/${planSetId}.design/${executionId}.json`);

// Text per top-level `## ` section (a `## BC <name>` heading is one section); text before the first heading is `(preamble)`. Fenced lines are not headings.
function splitSections(text) {
  const sections = new Map();
  let name = '(preamble)', lines = [], fence = false;
  const flush = () => { let key = name, n = 1; while (sections.has(key)) key = `${name} #${++n}`; sections.set(key, lines.join('\n')); };
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^## /.test(line)) { flush(); name = line.slice(3).trim(); lines = [line]; } else lines.push(line);
  }
  flush();
  if (sections.get('(preamble)') === '') sections.delete('(preamble)');
  return Object.fromEntries(sections);
}

export function sectionDigests(text) {
  return Object.fromEntries(Object.entries(splitSections(text)).map(([name, body]) => [name, digest(body)]));
}

// Documents compared per section; every other reviewed input (requirements, technology, source, UI) must be unchanged.
const sectionedDocuments = (planSetId, mode) => mode === 'design'
  ? tacticalDesignReviewDocuments(planSetId).filter((path) => path !== REQUIREMENTS(planSetId))
  : Object.values(SECTION_DOCUMENTS(planSetId));

async function currentSections({ root, planSetId, executionId, mode }) {
  const documents = {};
  for (const path of sectionedDocuments(planSetId, mode)) documents[path] = sectionDigests(await readStageDocument(root, path, executionId));
  return { documents };
}

// What changed since the recorded review, or null when an incremental review is not safe. `affected` lists the BIZ ids
// to trace; null means all of them.
async function incrementalImpact({ root, planSetId, executionId, mode, previous }) {
  try {
    if (!ID.test(previous.execution_id || '') || !/^[a-f0-9]{64}$/.test(previous.contract_snapshot || '')) return null;
    const file = sessionOutputPath(root, snapshotMapPath(previous.execution_id, previous.contract_snapshot), { create: false });
    const reviewed = JSON.parse(await readFile(file, 'utf8')).hashes;
    if (digest(JSON.stringify(reviewed)) !== previous.contract_snapshot) return null;
    const current = await tacticalContractHashes({ root, planSetId, executionId, mode });
    const sectioned = sectionedDocuments(planSetId, mode);
    if (Object.keys({ ...reviewed, ...current }).some((key) => !sectioned.includes(key) && (reviewed[key] ?? null) !== (current[key] ?? null))) return null;
    const changed_sections = [], affected = new Set(bizIds(JSON.stringify(previous.findings)));
    let total = 0, all = false;
    for (const path of sectioned) {
      const before = previous.documents[path];
      if (!before || typeof before !== 'object') return null;
      const after = splitSections(await readStageDocument(root, path, executionId));
      for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
        total += 1;
        if (Object.hasOwn(after, name) && before[name] === digest(after[name])) continue;
        changed_sections.push(`${path.split('/').at(-1)}: ${name}`);
        const ids = bizIds(Object.hasOwn(after, name) ? after[name] : '');
        if (!ids.length) all = true;
        for (const id of ids) affected.add(id);
      }
    }
    if (changed_sections.length * 2 > total) return null;
    return { changed_sections, affected: all ? null : [...affected] };
  } catch { return null; }
}

const normalizedFinding = (finding) => `${findingCategory(finding)} ${String(finding?.owner_stage || '')} ${String(finding?.summary || finding?.dependency_gap || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
const sameFinding = (a, b) => normalizedFinding(a) === normalizedFinding(b);

export async function recordTacticalDesignReview({ root, planSetId, executionId, contractSnapshot, reviewId, verdict, findings = [], at }) {
  const current = await currentSections({ root, planSetId, executionId, mode: 'design' });
  const path = designRecordPath(root, planSetId, executionId);
  let previous = null;
  try { previous = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous?.execution_id === executionId && previous?.review_id === reviewId) return;
  if (previous?.execution_id !== executionId) previous = null;
  const prior = Array.isArray(previous?.findings) ? previous.findings : [];
  const recurrence = findings.map((finding) => ({ ...finding, recurrence: prior.some((item) => sameFinding(item, finding)) ? 'recurring' : 'new' }));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, execution_id: executionId, review_id: reviewId, contract_snapshot: contractSnapshot, reviewed_at: at, verdict, findings: recurrence.map(({ recurrence: _recurrence, ...finding }) => finding), recurrence, ...current }));
}

const FINDING_LIMIT = 400;
const previousFindings = (findings) => findings
  .filter((finding) => typeof finding?.owner_stage === 'string' && (typeof finding.summary === 'string' || typeof finding.dependency_gap === 'string'))
  .map((finding) => finding.category
    ? ({ ...finding, gap: String(finding.summary || '').trim().slice(0, FINDING_LIMIT) })
    : ({ owner_stage: finding.owner_stage, gap: String(finding.dependency_gap).trim().slice(0, FINDING_LIMIT) }));
const fullDesignScope = () => ({ mode: 'design', review_mode: 'full', changed_sections: [], previous_findings: [], previous_review_at: null, recurring_findings: [] });
const fullScope = () => ({ mode: 'full', changed_sections: [], previous_findings: [], previous_review_at: null });

// This execution's record, else the latest record of an earlier execution of the same plan set.
async function latestDesignRecord(root, planSetId, executionId) {
  const read = async (id) => JSON.parse(await readFile(designRecordPath(root, planSetId, id), 'utf8'));
  try { const own = await read(executionId); return own?.execution_id === executionId ? own : null; } catch (error) { if (error.code !== 'ENOENT') return null; }
  let latest = null;
  for (const name of await readdir(dirname(designRecordPath(root, planSetId, executionId))).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const record = await read(name.slice(0, -5)).catch(() => null);
    if (record?.execution_id === name.slice(0, -5) && typeof record.reviewed_at === 'string' && (!latest || record.reviewed_at > latest.reviewed_at)) latest = record;
  }
  return latest;
}

async function designScope({ root, planSetId, executionId = null }) {
  const previous = await latestDesignRecord(root, planSetId, executionId);
  if (!previous || previous.plan_set_id !== planSetId || typeof previous.contract_snapshot !== 'string' || typeof previous.reviewed_at !== 'string' || !Array.isArray(previous.findings) || !Array.isArray(previous.recurrence) || !previous.documents || typeof previous.documents !== 'object') return { scope: fullDesignScope(), affected: null };
  const impact = await incrementalImpact({ root, planSetId, executionId, mode: 'design', previous });
  const recurring_findings = previous.recurrence
    .filter((finding) => finding?.recurrence === 'recurring')
    .map((finding) => ({ ...finding, gap: String(finding.summary || finding.dependency_gap || '').trim().slice(0, FINDING_LIMIT) }));
  return { scope: { mode: 'design', review_mode: impact ? 'incremental' : 'full', changed_sections: impact?.changed_sections || [], previous_findings: previousFindings(previous.findings), recurring_findings, previous_review_at: previous.reviewed_at }, affected: impact?.affected ?? null };
}

export async function tacticalDesignReviewScope(args) {
  return (await designScope(args)).scope;
}

export async function recordTacticalReviewSections({ root, planSetId, executionId = null, snapshotExecutionId = executionId, contractSnapshot = null, verdict, findings = [], at }) {
  const sections = await currentSections({ root, planSetId, executionId, mode: 'interface' });
  const path = recordPath(root, planSetId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, execution_id: snapshotExecutionId, contract_snapshot: contractSnapshot, reviewed_at: at, verdict, findings: findings.map((finding) => ({ ...finding })), ...sections }));
}

// The scope handed to the reviewer in its assignment. Any doubt (no or unreadable record, no per-path map, changed
// requirements, technology, source or UI, more than half of the sections changed) is `full`.
async function interfaceScope({ root, planSetId, executionId = null }) {
  let previous;
  try { previous = JSON.parse(await readFile(recordPath(root, planSetId), 'utf8')); } catch { return { scope: fullScope(), affected: null }; }
  if (!previous || previous.plan_set_id !== planSetId || typeof previous.reviewed_at !== 'string' || !Array.isArray(previous.findings) || !previous.documents || typeof previous.documents !== 'object') return { scope: fullScope(), affected: null };
  const base = { previous_findings: previousFindings(previous.findings), previous_review_at: previous.reviewed_at };
  const impact = await incrementalImpact({ root, planSetId, executionId, mode: 'interface', previous });
  if (!impact) return { scope: { ...fullScope(), ...base }, affected: null };
  return { scope: { mode: 'incremental', changed_sections: impact.changed_sections, ...base }, affected: impact.affected };
}

export async function tacticalContractReviewScope(args) {
  return (await interfaceScope(args)).scope;
}
