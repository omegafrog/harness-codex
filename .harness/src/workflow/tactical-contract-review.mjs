import { DESIGN_DUTY_TEXT } from './stage-duties.mjs';
import { createHash } from 'node:crypto';
import { declaredNames, distinctiveMethod, esc, ID_TOKEN } from './design-names.mjs';
import { downgradeOutOfScope } from './reopen-scope.mjs';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, lstat, stat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { readStageDocument, resolveStageDocument } from './stage-documents.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { canonicalStageId } from './worktree-stages.mjs';
import { publicationDone } from './runner-publication.mjs';
import { readContextDesign, clean, names } from './domain-model-gate.mjs';
import { checklistBlock } from './stage-references.mjs';
import { idDigests } from './id-input-digest.mjs';
import { reviewCriteriaDigest } from './review-criteria-digest.mjs';
import { readStampedRequirementIdDiff } from './requirements-id-diff.mjs';
import { documentLocations, locationsText, LOCATIONS_INSTRUCTION } from './id-locations.mjs';
import { documentIndexLines } from './document-index.mjs';
import { sourceDigests } from './source-digest-cache.mjs';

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
const indexNote = (documents) => { const text = documentIndexLines(Object.values(documents || {})); return text ? `${text}\n` : ''; };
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

// Screens have no design brief any more; executions prepared while they had one still name it, and their review must stay valid.
// The briefs named by the execution input's input_refs: { artifact.path: absolute file }.
export async function executionFrontendBriefFiles({ root, executionId }) {
  const files = {};
  if (!executionId) return files;
  const { findExecutionInput } = await import('./execution-input.mjs');
  const input = (await findExecutionInput(root, executionId).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }))?.input;
  const { assertWorkspaceTarget } = await import('../eval/case-workspace.mjs');
  for (const artifact of input?.input_refs || []) if (artifact.kind === 'frontend_design_brief' && ['session', 'control_session'].includes(artifact.base)) {
    const directory = artifact.base === 'control_session' ? input.context?.control_session_directory : input.session_directory;
    if (!directory) throw new Error('Frontend design brief has no session directory');
    await assertWorkspaceTarget(directory, artifact.path);
    files[artifact.path] = join(directory, artifact.path);
  }
  return files;
}

// Documents the design consistency reviewer reads: the interface contract documents plus such a brief when the execution names one.
// An unreadable brief is left out, so the assignment is what it was without one.
export async function designConsistencyReviewDocuments({ root, planSetId, executionId, mode = 'interface' }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode });
  if (mode !== 'interface') return documents;
  const briefs = await executionFrontendBriefFiles({ root, executionId }).catch(() => ({}));
  return { ...documents, ...briefs };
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
    for (const [path, file] of Object.entries(await executionFrontendBriefFiles({ root, executionId }))) hashes[`ui:${path}`] = digest(await readFile(file));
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
  // Every check looks at every file again (a file can change between independent reviewer events); only the bytes of a file whose stat is
  // unchanged are not read again.
  const digests = await sourceDigests({ root, paths: files, compute: (path) => sourceHash(root, path) });
  for (const path of files) hashes[`source:${path}`] = digests.get(path);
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
    if (oldBriefs.length > 1 || JSON.stringify(oldBriefs) !== JSON.stringify(newBriefs) || oldBriefs.some((item) => !/^[a-f0-9]{64}$/.test(item.sha256 || ''))) return null;
    if (oldBriefs.length && digest(await readFile(sessionOutputPath(root, oldBriefs[0].path, { create: false }))) !== oldBriefs[0].sha256) return null;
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
  // E2E addendum: the reviewed design is already published and implemented; the addendum gate keeps it unchanged.
  if ((await import('./e2e-addendum.mjs')).addendumActive(root, planSetId)) return;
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

// Interface mode: every range bundle of the current design needs a reviewer stop that read it completely, or an identical earlier result.
const unreadText = (gaps) => gaps.map((g) => `bundle ${g.k}: lines ${g.gaps.map(([a, b]) => `${a}-${b}`).join(', ')}`).join('; ');
function recheckProblem({ settled: { bundles, pending, gaps, invalid } }) {
  const fail = (message, reason) => ({ ok: false, message, reason, findings: [] });
  if (invalid.length) return fail(`[recheck bundle ${invalid[0].k}/${bundles.length}] ${invalid[0].problem}`, invalid[0].reason);
  if (gaps.length) return fail(`Recheck bundles were not read completely (${unreadText(gaps)}); start one fresh tactical_contract_reviewer per listed bundle.`, 'INCOMPLETE');
  // A recheck is never `unfinished`: a blocked result may leave it to the next execution.
  return fail(`Changed lines or disputes need a recheck: start ${pending.length} fresh tactical_contract_reviewer (recheck bundles ${pending.join(', ')} of ${bundles.length}). If this stage is returning blocked for an upstream finding, return blocked now without this review.`, 'MISSING');
}

// tactical-design after its first round: the ledger alone decides (design-review-ledger.mjs).
async function designLedgerGate({ root, planSetId, executionId, ledger }) {
  const { settleDesignLedger } = await import('./design-review-ledger.mjs');
  const { findingsMessage } = await import('./review-ledger.mjs');
  const settled = await settleDesignLedger({ root, planSetId, executionId, ledger });
  // Rules the first round left unjudged are judged first, so that one fix covers their conflicts too.
  const rules = settled.ruleReviewers && !['upstream', 'stopped'].includes(settled.state.action)
    ? `Rules not judged yet: ${settled.openRules.join(', ')}. Start ${settled.ruleReviewers} fresh design_consistency_reviewer in parallel (Harness hands each its rules)` : '';
  if (settled.state.action === 'recheck') { const problem = recheckProblem({ settled }); return { ...problem, message: rules ? `${rules}, together with the reviewer named next. ${problem.message}` : problem.message, ledger: true }; }
  if (rules) return { ok: false, message: `${rules} and wait for them before you edit${settled.state.open.length ? '; then fix their conflicts and the open findings in one batch' : ''}.`, reason: 'MISSING', findings: [], ledger: true };
  const open = settled.state.open.map(({ category, owner_stage, summary, evidence, rationale }) => ({ category, owner_stage, summary, evidence, rationale }));
  if (open.length) return { ok: false, message: findingsMessage(settled.state, planSetId), reason: 'REVISE', findings: open, ledger: true };
  return { ok: true, reason: 'PASS', findings: ledger.notes || [], ledger: true };
}

async function rangeReviewGate({ root, planSetId, executionId, draft, implementedState, events, ownStop, log, fail }) {
  const range = await import('./range-review.mjs');
  const mode = 'interface';
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode });
  const coverage = log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'range_review_coverage');
  const book = await import('./review-ledger.mjs');
  const texts = await book.readDocumentTexts(documents);
  const list = (ks) => ks.join(', ');
  const criteria = await reviewCriteriaDigest(root);
  let ledger = await book.ensureLedger({ root, planSetId, executionId, criteria, events, coverage });
  if (!ledger) {
    const bundles = await range.buildBundles({ documents });
    const state = await range.rangeGateState({ root, planSetId, executionId, bundles, events, coverage });
    if (state.invalid.length) { const first = state.invalid[0]; return fail(`[review bundle ${first.k}/${bundles.length}] ${first.problem}`, first.reason); }
    if (state.gaps.length) return { ...fail(`Review bundles ${list(state.gaps.map((g) => g.k))} of ${bundles.length} were not read completely (${unreadText(state.gaps)}); start one fresh tactical_contract_reviewer per listed bundle, in parallel.`, 'INCOMPLETE'), unfinished: true };
    if (state.missing.length) {
      const none = !events.some((e) => e.event === 'SubagentStop');
      return { ...fail(`${none ? 'Run a fresh independent tactical_contract_reviewer before completing this stage. ' : ''}Review bundles ${list(state.missing)} of ${bundles.length} have no reviewer for the current design; start one fresh tactical_contract_reviewer per listed bundle, in parallel.`, 'MISSING'), unfinished: true };
    }
    const first = state.reviews.find((r) => r.stop)?.stop ?? null;
    const snapshot = ownStop?.contract_snapshot ?? first?.contract_snapshot ?? null;
    if (snapshot) {
      const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed: snapshot });
      if (!fresh && !(implementedState && await onlyImplementationChanges({ root, planSetId, executionId, state: implementedState, reviewed: snapshot, current: hashes }))) return fail('The design or source changed after the independent review; run it again before approval.', 'STALE');
    }
    ledger = await book.writeFirstLedger({ root, planSetId, executionId, criteria, texts, state });
  }
  const settled = await book.settleLedger({ root, planSetId, executionId, ledger, texts, events, coverage, checkStop: range.checkRangeReview, maxBytes: range.BUNDLE_MAX_BYTES });
  const { state } = settled;
  if (state.action === 'recheck') return recheckProblem({ settled });
  // After completion the reviewed snapshot, source included, must still hold. During the stage the ledger follows the documents
  // itself, and an execution that needed no reviewer has no snapshot of its own.
  if (!draft && ownStop?.contract_snapshot) {
    const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed: ownStop.contract_snapshot });
    if (!fresh && !(implementedState && await onlyImplementationChanges({ root, planSetId, executionId, state: implementedState, reviewed: ownStop.contract_snapshot, current: hashes }))) return fail('The design or source changed after the independent review; run it again before approval.', 'STALE');
  }
  const review = { verdict: state.open.length ? 'revise' : 'pass', findings: [...state.open.map((f) => ({ category: f.category, owner_stage: f.owner_stage, summary: f.summary, evidence: f.evidence, rationale: f.rationale })), ...(ledger.notes || [])] };
  if (ledger.stop) await recordReview({ root, planSetId, executionId, draft, mode, stop: { ...ledger.stop, result: JSON.stringify(review) }, review }).catch(() => {});
  if (state.open.length) return fail(book.findingsMessage(state, planSetId), 'REVISE', review.findings.filter((f) => findingCategory(f) !== 'nonblocking'));
  return { ok: true, reason: 'PASS', findings: ledger.notes || [] };
}

// `firstRound` asks for the per-id result of the first design round only, without the ledger built from it.
export async function tacticalContractReview({ root, planSetId, executionId, draft = true, implementedState = null, firstRound = false }) {
  const fail = (message, reason = 'INVALID', findings = []) => ({ ok: false, message, reason, findings });
  if (!ID.test(executionId || '')) return fail('The tactical contract review execution is missing.');
  const path = sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false });
  const log = await readFile(path, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const ownStop = events.findLast((e) => e.event === 'SubagentStop');
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  if (ledger && mode === 'design' && !firstRound) {
    const findings = await (await import('./design-review-ledger.mjs')).ensureDesignLedger({ root, planSetId, executionId });
    if (findings) return designLedgerGate({ root, planSetId, executionId, ledger: findings });
  }
  if (ledger && mode === 'interface') return rangeReviewGate({ root, planSetId, executionId, draft, implementedState, events, ownStop, log, fail });
  // Reviewer results for the same snapshot from earlier executions count; the freshness check below stays the hard gate.
  const snapshot = ownStop?.contract_snapshot ?? await tacticalContractSnapshot({ root, planSetId, executionId, mode }).catch(() => null);
  const carried = snapshot ? await carriedReviewerEvents({ root, executionId, snapshot }) : [];
  const all = [...carried, ...events];
  const lastStop = ownStop || all.findLast((e) => e.event === 'SubagentStop');
  if (!lastStop) {
    // Every id may be carried from earlier verified reviews: then no reviewer is needed and the carried results are the review.
    const full = snapshot ? await tacticalReviewAssignment({ root, planSetId, executionId, mode, withFacts: false }).catch(() => null) : null;
    const plan = full ? await carryPlan({ root, planSetId, executionId, mode, assignment: full, snapshot }) : null;
    if (plan?.carried_all) {
      const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed: snapshot });
      if (!fresh) return fail(`The design or source changed after the independent review; run it again before approval.`, 'STALE');
      const review = { verdict: 'pass', findings: [], checked: plan.carried_checked, traces: plan.carried_traces };
      const stop = { agent_id: 'carried', session_id: 'carried', contract_snapshot: snapshot, recorded_at: new Date().toISOString(), result: JSON.stringify({ ...review, carried_all: true }) };
      await recordReview({ root, planSetId, executionId, draft, mode, stop, review, carriedIds: [...plan.carried_ids, ...plan.carried_traces.map((t) => t.requirement_id)], carriedAll: true }).catch(() => {});
      return { ok: true, reason: 'PASS', findings: [], carried_all: true };
    }
  }
  if (!lastStop) return fail(`Run a fresh independent tactical_contract_reviewer before completing this stage. harness-contract-review.mjs is not the tactical review path.`, 'MISSING');
  const { entries, count } = shardEntries(all, snapshot);
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((k) => !entries.some((entry) => entry.shard === k));
  if (missing.length) return { ...fail(`Review shards ${missing.join(', ')} of ${count} have no reviewer for the current design; start one fresh tactical_contract_reviewer per missing shard, in parallel (Harness assigns each its shard).`, 'MISSING'), unfinished: true };
  const label = (entry) => count > 1 ? `[review shard ${entry.shard}/${count}] ` : '';
  const checked = [];
  let incomplete = null;
  const pendingUnverified = [];
  const pendingUnproven = [];
  for (const entry of entries) {
    const { start, stop } = entry;
    const result = checkReview({ start, stop, ledger, mode });
    if (result.reason === 'UNVERIFIED') return fail(`${label(entry)}${result.problem}${await reviewerSnapshotNote({ root, executionId, start, stop })}`, result.reason);
    if (result.reason === 'INVALID') return fail(`${label(entry)}${result.problem}`, result.reason);
    if (result.reason) incomplete ||= { problem: `${label(entry)}${result.problem}`, reason: result.reason };
    else {
      // An earlier stop of this shard keeps its ok/gap results; a narrowed stop overrides only the ids it was given.
      const merged = ledger ? mergeShardHistory(await withUnproven(root, shardHistory(all, snapshot, entry.shard, { ledger, mode })), mode, stop) : null;
      if (merged?.unverified.length) pendingUnverified.push({ shard: entry.shard, ids: merged.unverified });
      if (merged?.unproven?.length) pendingUnproven.push(...merged.unproven);
      const review = merged?.review || result.review;
      checked.push({ ...entry, review, unresolvedFindings: merged ? review.findings.filter((finding) => findingCategory(finding) !== 'nonblocking') : result.unresolvedFindings });
    }
  }
  const { fresh, hashes } = await reviewerFreshness({ root, planSetId, executionId, draft, mode, reviewed: snapshot });
  if (incomplete) return fail(incomplete.problem, incomplete.reason);
  if (!fresh && !(implementedState && await onlyImplementationChanges({ root, planSetId, executionId, state: implementedState, reviewed: snapshot, current: hashes }))) return fail(`The design or source changed after the independent review; run it again before approval.${await reviewerSnapshotNote({ root, executionId, stop: lastStop, current: hashes })}`, 'STALE');
  if (pendingUnverified.length) return { ...fail(`The reviewer did not finish these ids: ${pendingUnverified.map(({ shard, ids }) => `${count > 1 ? `shard ${shard}/${count}: ` : ''}${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ` (+${ids.length - 20} more)` : ''}`).join('; ')}. ${unprovenNote(pendingUnproven)}Do not end the stage: start one fresh tactical_contract_reviewer per listed shard now; Harness narrows it to exactly the listed unverified ids. Only when a fresh reviewer has returned the same id unverified ${UNVERIFIED_CAP} times may you stop, and then report the stage as blocked with the ids listed, not as failed.`, 'INCOMPLETE'), unfinished: true };
  const { review, carried: carriedIds } = withCarried(mergeReviews(checked.map((entry) => entry.review)), checked.map((entry) => entry.start));
  const unresolvedFindings = checked.flatMap((entry) => entry.unresolvedFindings);
  // Scope records are advisory only: the snapshot freshness check remains the hard gate.
  // Design and interface reviews keep independent records because they review different document sets.
  await recordReview({ root, planSetId, executionId, draft, mode, stop: count > 1 || carriedIds.length ? { ...lastStop, result: JSON.stringify(review) } : lastStop, review, carriedIds }).catch(() => {});
  if (review.verdict !== 'pass') return { ...fail(`Independent review found unresolved implementation contracts: ${JSON.stringify(unresolvedFindings)}`, 'REVISE', unresolvedFindings), followups: review.findings.filter((finding) => findingCategory(finding) === 'nonblocking') };
  return { ok: true, reason: 'PASS', findings: review.findings.filter((finding) => findingCategory(finding) === 'nonblocking') };
}

export const REVIEW_SHARD_SIZE = 18;
export const reviewShardCount = (requiredIds) => Math.max(1, Math.ceil((requiredIds?.length || 0) / REVIEW_SHARD_SIZE));

// Contiguous balanced slice of the required ids, and a round-robin share of the requirement ids, for shard k (1-based) of n.
export function reviewShardSlice({ required_ids = [], requirement_ids = [] }, k, n) {
  const base = Math.floor(required_ids.length / n), extra = required_ids.length % n;
  const start = (k - 1) * base + Math.min(k - 1, extra);
  const ids = required_ids.slice(start, start + base + (k <= extra ? 1 : 0));
  return { required_ids: ids, requirement_ids: requirement_ids.filter((_, i) => i % n === k - 1) };
}

export { declaredNames, distinctiveMethod };
export const CALLER_CAP_PER_ID = 8;
export const CALLER_TOTAL_CAP = 120;

// Deterministic caller rows per id: lines of the design documents whose own id (first id token) differs from the reviewed id
// and that name the id or one of its declared names. Line numbers and caller ids only; the reviewer reads the lines itself.

export async function callerLocations({ documents, ids }) {
  const texts = [];
  for (const file of Object.values(documents || {})) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text !== null) texts.push({ path: file, lines: text.split('\n') });
  }
  const out = {}; let total = 0;
  const all = texts.flatMap((t) => t.lines);
  for (const id of ids) {
    const declared = declaredNames(all, id);
    const methods = declared.filter((n) => n.includes('.'));
    const bare = [...new Set(methods.map((n) => n.split('.')[1]).filter(distinctiveMethod))];
    const types = [...new Set(declared.map((n) => n.split('.')[0]))];
    const word = (n) => `(?<![A-Za-z0-9_-])${esc(n)}(?![A-Za-z0-9_-])`;
    const idRe = new RegExp(word(id));
    const methodRe = new RegExp([...methods.map(word), ...bare.map((m) => `(?<![A-Za-z0-9_])${esc(m)}\\(`)].join('|') || '(?!)');
    const typeRe = new RegExp(types.map(word).join('|') || '(?!)');
    const cands = [];
    for (const { path, lines } of texts) {
      lines.forEach((line, i) => {
        const tier = methodRe.test(line) ? 0 : typeRe.test(line) ? 1 : idRe.test(line) ? 2 : -1;
        if (tier < 0) return;
        const first = line.startsWith('|') ? line.split('|')[1] || '' : line;
        const owner = first.match(ID_TOKEN)?.[0] ?? (line.startsWith('|') ? null : line.match(ID_TOKEN)?.[0]);
        const own = line.match(/\b([A-Z][A-Za-z0-9]*(?:Service|Port|Gateway|Repository))(?:\.([a-z][A-Za-z0-9]*))?/);
        const declares = own && declared.includes(own[2] ? `${own[1]}.${own[2]}` : own[1]);
        // A row without its own id token (e.g. a port row) is attributed to the nearest id above it, else its type name.
        if (declares || owner === id || (!owner && own?.[1] === id)) return; // a row is not its own caller
        // Only a row that can call: an Application Service row or a port/service/repository/gateway row. A requirement, rule
        // or prose line that mentions the id (BIZ-02, a BC name, a Korean heading) calls nothing, and asking the reviewer to
        // record it only sent correct reviews back.
        if (owner ? !AS_ID.test(owner) : !own) return;
        const caller_id = owner || own[1];
        if (caller_id) cands.push({ tier, path, line: i + 1, caller_id });
      });
    }
    const list = cands.map((c, n) => ({ ...c, n })).sort((x, y) => x.tier - y.tier || x.n - y.n)
      .slice(0, Math.max(0, Math.min(CALLER_CAP_PER_ID, CALLER_TOTAL_CAP - total))).map(({ path, line, caller_id }) => ({ path, line, caller_id }));
    if (list.length) { out[id] = list; total += list.length; }
  }
  return out;
}

// The assignment narrowed to one shard. N=1 returns the whole assignment unchanged apart from its symbol facts.
export async function shardAssignment({ root, assignment, shard = 1, shardCount = 1, only = null }) {
  const full = reviewShardSlice(assignment, shard, shardCount);
  // A narrowed re-claim reviews only the ids an earlier reviewer left unverified, without new traces.
  const slice = Array.isArray(only) ? { required_ids: full.required_ids.filter((id) => only.includes(id)), requirement_ids: [] } : full;
  const own = new Set(slice.required_ids);
  const symbol_facts = await symbolFacts({ root, ids: slice.required_ids });
  const locations = await documentLocations({ documents: assignment.documents, ids: [...slice.required_ids, ...slice.requirement_ids] });
  const { symbol_facts: _all, ...rest } = assignment;
  const caller_locations = await callerLocations({ documents: assignment.documents, ids: slice.required_ids });
  return { ...rest, ...slice, ...(Object.keys(caller_locations).length ? { caller_locations } : {}), unchangeable_ids: assignment.unchangeable_ids.filter((id) => own.has(id)), ...(shardCount > 1 ? { shard, shard_count: shardCount } : {}), ...(Array.isArray(only) ? { narrowed: true } : {}), ...(locations.length ? { locations } : {}), ...(symbol_facts.length ? { symbol_facts } : {}) };
}

// Latest reviewer stop per shard for one contract snapshot; a start record without shard fields is shard 1 of 1 (legacy).
// Reviewer events of this snapshot from other executions (oldest first), to be placed before the current execution's events.
// True when every shard (one or many) is settled and none has unverified ids: any new reviewer start is denied.
export function allShardsSettled({ settled, shardCount, pending }) {
  return Array.from({ length: shardCount }, (_, i) => i + 1).every((k) => settled.has(k)) && !(pending?.size > 0);
}

// A reviewer whose start was denied (or never recorded) has no shard: its stop is neither a result nor an error.
export function liveReviewerEvents(events) {
  const live = new Set();
  const denied = new Set();
  return events.filter((e) => {
    if (e.event === 'SubagentStart') { if (e.denied === true) { denied.add(e.agent_id); return false; } live.add(e.agent_id); return true; }
    if (e.event === 'SubagentStop') return live.has(e.agent_id) && !denied.has(e.agent_id);
    return true;
  });
}

export async function carriedReviewerEvents({ root, executionId, snapshot }) {
  const safe = (v) => String(v).replace(/[^A-Za-z0-9._-]/g, '_');
  const base = sessionOutputPath(root, 'runtime/executions', { create: false });
  // The same design judged by other criteria is not reviewed yet. A start that recorded no criteria counts as other criteria.
  const criteria = await reviewCriteriaDigest(root);
  const out = [];
  for (const name of await readdir(base).catch(() => [])) {
    if (name === executionId || !existsSync(join(base, name, 'review-shards', safe(snapshot)))) continue;
    const log = await readFile(join(base, name, 'subagents.jsonl'), 'utf8').catch(() => '');
    for (const line of log.split('\n')) {
      try { const e = JSON.parse(line); if (e.agent_type === 'tactical_contract_reviewer' && e.contract_snapshot === snapshot) out.push(e); } catch {}
    }
  }
  const other = new Set(criteria === 'absent' ? [] : out.filter((e) => e.event === 'SubagentStart' && e.criteria_digest !== criteria).map((e) => e.agent_id));
  return liveReviewerEvents(out.filter((e) => !other.has(e.agent_id)).map((e, i) => ({ e, i })).sort((x, y) => String(x.e.recorded_at || '').localeCompare(String(y.e.recorded_at || '')) || x.i - y.i).map(({ e }) => e));
}

function shardEntries(events, snapshot) {
  const byShard = new Map();
  let count = 1;
  events.forEach((stop, index) => {
    if (stop.event !== 'SubagentStop' || stop.contract_snapshot !== snapshot) return;
    const start = events.slice(0, index).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
    const shard = Number.isInteger(start?.shard) && start.shard >= 1 ? start.shard : 1;
    count = Math.max(count, Number.isInteger(start?.shard_count) && start.shard_count >= 1 ? start.shard_count : 1);
    byShard.set(shard, { shard, start, stop });
  });
  return { entries: [...byShard.values()].filter((entry) => entry.shard <= count).sort((x, y) => x.shard - y.shard), count };
}

export const UNVERIFIED_CAP = 3;

// Every valid stop of shard k for one snapshot, from the latest stop that reviewed the whole shard (not a narrowed re-claim) on.
function shardHistory(events, snapshot, shard, { ledger, mode }) {
  const history = [];
  events.forEach((stop, index) => {
    if (stop.event !== 'SubagentStop' || stop.contract_snapshot !== snapshot) return;
    const start = events.slice(0, index).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
    if ((Number.isInteger(start?.shard) && start.shard >= 1 ? start.shard : 1) !== shard) return;
    const result = checkReview({ start, stop, ledger, mode });
    if (result.problem) return;
    if (start.narrowed !== true) history.length = 0;
    history.push({ start, stop, review: result.review });
  });
  return history;
}

// Marks each history item of a checked-evidence reviewer with the ok ids whose evidence names no existing path.
async function withUnproven(root, history) {
  for (const item of history) if (item.start?.checked_evidence === true) item.unproven = new Set(await unevidencedOkIds({ root, review: item.review, structured: item.start.checked_paths === true }));
  return history;
}

// One shard's result as of its latest stop: per id the latest checked entry, traces by requirement_id, findings of every stop.
// An id that stayed unverified UNVERIFIED_CAP times becomes a gap with a synthetic needs_verification finding.
function unprovenNote(items) {
  if (!items.length) return '';
  const paths = items.some((item) => item.paths === true);
  const listed = items.slice(0, 8).map(({ id, evidence }) => `${id}: "${evidence.slice(0, 140)}"`).join('; ');
  return `Of these, the reviewer marked ok but ${paths ? 'paths lists' : 'the evidence names'} no existing repository file path: ${listed}${items.length > 8 ? ` (+${items.length - 8} more)` : ''}. An ok entry's ${paths ? 'paths' : 'evidence'} must name an existing repository-relative file (for a symbol already in code, its source file, not a design document). `;
}

function mergeShardHistory(history, mode, latestStop = null) {
  if (!history.length || (latestStop && history.at(-1).stop !== latestStop)) return null;
  const checked = new Map(), traces = new Map(), attempts = new Map(), downgraded = new Set();
  for (const { review, unproven } of history) {
    for (let entry of review.checked || []) {
      // An ok id whose evidence names no existing path is re-reviewed like an unverified id, under the same cap.
      if (entry.result === 'ok' && unproven?.has(entry.id)) { entry = { ...entry, result: 'unverified' }; downgraded.add(entry.id); } else downgraded.delete(entry.id);
      checked.set(entry.id, entry);
      if (entry.result === 'unverified') attempts.set(entry.id, (attempts.get(entry.id) || 0) + 1);
    }
    for (const trace of review.traces || []) traces.set(trace.requirement_id, trace);
  }
  const findings = history.flatMap(({ review }) => review.findings);
  let verdict = history.some(({ review }) => review.verdict !== 'pass') ? 'revise' : 'pass';
  const unverified = [];
  const capped = [];
  for (const entry of checked.values()) {
    if (entry.result !== 'unverified') continue;
    if (attempts.get(entry.id) >= UNVERIFIED_CAP) { capped.push(entry); checked.set(entry.id, { ...entry, result: 'gap' }); } else unverified.push(entry.id);
  }
  if (capped.length) {
    verdict = 'revise';
    findings.push({ category: 'needs_verification', owner_stage: mode === 'design' ? 'application-service' : 'interface', summary: `검토자가 ${UNVERIFIED_CAP}번 좁혀 재검토해도 ${capped.map((entry) => entry.id).slice(0, 10).join(', ')}${capped.length > 10 ? ` 외 ${capped.length - 10}건` : ''}을(를) 검증하지 못했습니다.`, evidence: capped.slice(0, 5).map((entry) => `${entry.id}: ${entry.evidence}`).join(' | '), rationale: `The reviewer could not verify these ids after ${UNVERIFIED_CAP} narrowed attempts, so the design cannot be shown to cover them.` });
  }
  const review = { verdict, findings, checked: [...checked.values()] };
  if (history.some(({ review: r }) => Array.isArray(r.traces))) review.traces = [...traces.values()];
  const unprovenIds = unverified.filter((id) => downgraded.has(id)).map((id) => ({ id, evidence: String(checked.get(id)?.evidence ?? ''), paths: history.at(-1)?.start?.checked_paths === true }));
  return { review, unverified, unproven: unprovenIds, attempt: history.length };
}

// Shards of this snapshot that still have unverified ids (below the cap), with the number of stops so far; used to narrow a re-claim.
export async function unverifiedShards({ root, executionId, snapshot }) {
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  events.unshift(...await carriedReviewerEvents({ root, executionId, snapshot }));
  const pending = new Map();
  if (!ledger) return pending;
  for (const { shard } of shardEntries(events, snapshot).entries) {
    const merged = mergeShardHistory(await withUnproven(root, shardHistory(events, snapshot, shard, { ledger, mode })), mode);
    if (merged?.unverified.length) pending.set(shard, { ids: merged.unverified, attempt: merged.attempt });
  }
  return pending;
}

// Per shard of this snapshot: `settled` shards need no further run (latest valid full stop is pass, or two distinct reviewers gave a valid full stop),
// `second` shards have valid full stops of one reviewer only, the latest being revise, and may get one second opinion.
// Only stops the finish gate accepts count; an invalid or incomplete stop leaves the shard as it was.
export async function shardSettlement({ root, executionId, snapshot }) {
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const own = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const events = [...await carriedReviewerEvents({ root, executionId, snapshot }), ...own];
  const complete = await completeShards({ root, executionId, snapshot }).catch(() => new Set());
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  const full = new Map();
  events.forEach((stop, index) => {
    if (stop.event !== 'SubagentStop' || stop.contract_snapshot !== snapshot) return;
    const start = events.slice(0, index).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
    if (!start || start.narrowed) return;
    const result = checkReview({ start, stop, ledger, mode });
    if (result.problem) return;
    const shard = Number.isInteger(start.shard) && start.shard >= 1 ? start.shard : 1;
    const seen = full.get(shard) || { agents: new Set(), latest: null };
    seen.agents.add(stop.agent_id); seen.latest = result.review.verdict;
    full.set(shard, seen);
  });
  const settled = new Set(); const second = new Set();
  for (const [shard, { agents, latest }] of full) {
    if (!complete.has(shard)) continue;
    if (latest === 'pass' || agents.size >= 2) settled.add(shard); else second.add(shard);
  }
  return { settled, second };
}

// The unresolved (not nonblocking) findings of the merged shard results of this snapshot, as { owner_stage, summary }. Read-only; any error yields [].
export async function standingFindings({ root, executionId, snapshot }) {
  try {
    const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
    const own = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
    const events = [...await carriedReviewerEvents({ root, executionId, snapshot }), ...own];
    const { ledger, mode } = await executionReviewInfo(root, executionId);
    const out = [];
    for (const { shard } of shardEntries(events, snapshot).entries) {
      const merged = mergeShardHistory(await withUnproven(root, shardHistory(events, snapshot, shard, { ledger, mode })), mode);
      for (const finding of merged?.review.findings || []) if (findingCategory(finding) !== 'nonblocking') out.push({ owner_stage: finding.owner_stage, summary: String(finding.summary || '') });
    }
    return out;
  } catch { return []; }
}

// Why a reviewer start was denied, for the caller who started it. `allResults`: every shard has a complete result for this snapshot.
export function reviewerDenialReason({ carriedAll = false, allResults = false, standing = [] }) {
  if (carriedAll) return 'No reviewer is needed: every required id was carried from earlier verified reviews of unchanged design lines. Submit the completed result.';
  if (allResults && standing.length) {
    const lines = standing.slice(0, 5).map((f) => `[${f.owner_stage}] ${f.summary.length > 160 ? `${f.summary.slice(0, 157)}...` : f.summary}`);
    return `Every review shard already has a result for this snapshot and these findings still stand, so submitting completed will be refused: ${lines.join(' | ')}${standing.length > 5 ? ` (+${standing.length - 5} more)` : ''}. Fix the ones you own in your documents (that makes a new snapshot, then run fresh reviewers), or return blocked / DEPENDENCY_INCOMPLETE with that owner_stage for one owned by an earlier stage. Re-running reviewers on unchanged documents and messaging a finished reviewer do not clear a finding. If a second-opinion reviewer is still running, wait for it first.`;
  }
  if (allResults) return 'Every review shard already has a result for this snapshot and no finding stands. Submit the completed result; no more reviewers are needed.';
  return 'Every remaining review shard is currently claimed by a running reviewer. Wait for the running reviewers to finish, then submit.';
}

// Shards whose latest merged result for this snapshot has no unverified ids (carried and current events).
export async function completeShards({ root, executionId, snapshot }) {
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const own = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const events = [...await carriedReviewerEvents({ root, executionId, snapshot }), ...own];
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  const done = new Set();
  if (!ledger) return done;
  for (const { shard } of shardEntries(events, snapshot).entries) {
    const merged = mergeShardHistory(await withUnproven(root, shardHistory(events, snapshot, shard, { ledger, mode })), mode);
    if (merged && !merged.unverified.length) done.add(shard);
  }
  return done;
}

function mergeReviews(reviews) {
  if (reviews.length === 1) return reviews[0];
  const merged = { verdict: reviews.some((r) => r.verdict !== 'pass') ? 'revise' : 'pass', findings: reviews.flatMap((r) => r.findings) };
  if (reviews.some((r) => Array.isArray(r.checked))) merged.checked = reviews.flatMap((r) => r.checked || []);
  if (reviews.some((r) => Array.isArray(r.traces))) merged.traces = reviews.flatMap((r) => r.traces || []);
  return merged;
}

// ---- Per-id carry across snapshots -------------------------------------------------------------------------------
// An id whose own design lines (every line naming it, see id-input-digest.mjs) and symbol facts are unchanged keeps an earlier ok.
// Only results of snapshots other than the current one are used, so the remaining ids (and shard numbers) stay stable while
// the current snapshot's reviewers report. Any doubt, or an error, carries nothing.
const INCOMPLETE_TRACE = /(?:missing|gap|unknown|미정|누락|끊김)/i;
const carriable = (id) => typeof id === 'string' && !/^P\d+$/.test(id);

// Recorded on each reviewer start beside id_digests. A start without it used version 1, which also digested every line
// of the requirement ids cited on the id's own lines.
export const ID_DIGEST_VERSION = 2;

// Whether `id` has the same inputs now as when `start` was recorded, comparing with the formula that start used. A version 1
// match implies equal version 2 content, since version 1 covers a superset of the lines. Unknown versions never match.
function sameInputs(start, id, { digests, legacy }) {
  const version = start.id_digest_version ?? 1;
  const current = version === ID_DIGEST_VERSION ? digests : version === 1 ? legacy : null;
  return Boolean(current?.[id]) && start.id_digests[id] === current[id];
}

// Digest of every required and requirement id of an assignment at the current documents and source.
export async function assignmentDigests(args) {
  return (await assignmentDigestSets(args)).digests;
}

// The same in the current formula (`digests`) and in version 1 (`legacy`), for comparing with older starts.
export async function assignmentDigestSets({ root, planSetId, executionId, assignment }) {
  const documents = {};
  for (const [logical, file] of Object.entries(assignment.documents || {})) documents[logical] = await readFile(file, 'utf8').catch(() => '');
  const requirements = `docs/specs/${planSetId}/requirements.md`;
  if (!(requirements in documents)) documents[requirements] = await readStageDocument(root, requirements, executionId).catch(() => '') ?? '';
  const required = (assignment.required_ids || []).filter(carriable);
  const reqs = [...new Set([...(assignment.known_requirement_ids || []), ...(assignment.requirement_ids || [])])];
  const facts = await symbolFacts({ root, ids: required });
  const factsById = Object.fromEntries(required.map((id) => [id, codeIdentifiers([id]).map((symbol) => facts.find((fact) => fact.symbol === symbol)).filter(Boolean).map(({ symbol, found }) => ({ symbol, found }))]));
  const needles = [...required, ...reqs, ...codeIdentifiers(required)];
  // The review criteria are mixed into every digest: changed criteria (or an older start without it) make no earlier result carriable.
  const criteria = await reviewCriteriaDigest(root);
  const of = (links) => idDigests({ ids: [...required, ...reqs], documents, needles, links, facts: factsById, unchangeable: assignment.unchangeable_ids || [], hash: (text) => digest(`criteria:${criteria}\n${text}`) });
  return { digests: of([]), legacy: of(reqs) };
}

// A reviewer hook handles one event in its own short process and asks for the same facts several times. It turns this reuse on; a longer
// process always looks again.
let eventFacts = null;
export function reuseFactsForThisEvent() { eventFacts ??= new Map(); }
function eventFact(key, compute) {
  if (!eventFacts) return compute();
  if (!eventFacts.has(key)) eventFacts.set(key, compute());
  return eventFacts.get(key);
}

// Every reviewer stop with the start that recorded its digests, across every execution (current included), oldest first.
async function reviewerPairs(base) {
  const pairs = [];
  for (const name of await readdir(base).catch(() => [])) {
    const log = await readFile(join(base, name, 'subagents.jsonl'), 'utf8').catch(() => '');
    if (!log.includes('"id_digests"')) continue;
    const events = liveReviewerEvents(log.split('\n').filter((line) => line.includes('"tactical_contract_reviewer"')).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
    events.forEach((stop, index) => {
      if (stop.event !== 'SubagentStop') return;
      const start = events.slice(0, index).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
      if (start?.id_digests && typeof start.id_digests === 'object' && start.checked_evidence === true) pairs.push({ start, stop, order: pairs.length });
    });
  }
  return pairs.sort((a, b) => String(a.stop.recorded_at || '').localeCompare(String(b.stop.recorded_at || '')) || a.order - b.order);
}

// The latest valid result of every id and requirement trace from reviewer stops of snapshots other than `snapshot`,
// across every execution (current included), oldest first. Each keeps the digests its start recorded.
// With `sets` (the current digests) nothing is judged when no start matches any of them: then no result can carry.
async function priorReviewResults({ root, snapshot, ledger, mode, onlyMode = null, sets = null }) {
  const base = sessionOutputPath(root, 'runtime/executions', { create: false });
  const pairs = (await eventFact(`pairs:${base}`, () => reviewerPairs(base))).filter(({ start, stop }) => stop.contract_snapshot !== snapshot && (!onlyMode || start.review_mode === onlyMode));
  const byId = new Map(), byRequirement = new Map();
  if (sets && !pairs.some(({ start }) => Object.keys(start.id_digests).some((id) => sameInputs(start, id, sets)))) return { byId, byRequirement };
  for (const { start, stop } of pairs) {
    const result = checkReview({ start, stop, ledger, mode });
    if (result.problem) continue;
    const open = result.raisedVerdict ? result.unresolvedFindings.map((finding) => JSON.stringify(finding)) : [];
    const named = (id) => open.some((text) => new RegExp(`(?<![A-Za-z0-9_-])${esc(id)}(?![A-Za-z0-9_-])`).test(text));
    // A raised review whose findings name none of its ids proves no id ok.
    const unnamed = open.length && !(result.review.checked || []).some((entry) => named(entry.id));
    for (const entry of result.review.checked || []) if (entry.result !== 'unchanged' && !(entry.result === 'ok' && (unnamed || named(entry.id)))) byId.set(entry.id, { entry, start });
    for (const trace of result.review.traces || []) byRequirement.set(trace.requirement_id, { trace, start });
  }
  return { byId, byRequirement };
}

// The assignment without what earlier verified reviews already settled. Never throws; `carried_all` means no reviewer is needed.
export async function carryPlan({ root, planSetId, executionId, mode = 'interface', assignment, snapshot }) {
  const none = { digests: {}, carried_ids: [], carried_checked: [], carried_traces: [], required_ids: assignment.required_ids, requirement_ids: assignment.requirement_ids, carried_all: false };
  try {
    const { ledger } = await executionReviewInfo(root, executionId);
    if (!ledger || !snapshot) return none;
    const sets = await assignmentDigestSets({ root, planSetId, executionId, assignment });
    const { digests } = sets;
    const { byId, byRequirement } = await priorReviewResults({ root, snapshot, ledger, mode, sets });
    const candidates = (assignment.required_ids || []).filter((id) => carriable(id) && byId.get(id)?.entry.result === 'ok' && sameInputs(byId.get(id).start, id, sets));
    const unproven = new Set(await unevidencedOkIds({ root, review: { checked: candidates.map((id) => byId.get(id).entry) } }));
    const carried_checked = candidates.filter((id) => !unproven.has(id)).map((id) => { const { id: i, result, evidence } = byId.get(id).entry; return { id: i, result, evidence }; });
    const carried = new Set(carried_checked.map((entry) => entry.id));
    const carried_traces = [];
    for (const requirement of assignment.requirement_ids || []) {
      const prior = byRequirement.get(requirement);
      if (!prior || !sameInputs(prior.start, requirement, sets) || INCOMPLETE_TRACE.test(prior.trace.path)) continue;
      const text = `${prior.trace.path}\n${prior.trace.evidence}`;
      const cited = Object.keys(digests).filter((id) => id !== requirement && text.includes(id) && new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text));
      if (cited.every((id) => sameInputs(prior.start, id, sets))) carried_traces.push({ requirement_id: requirement, path: prior.trace.path, evidence: prior.trace.evidence });
    }
    const doneRequirements = new Set(carried_traces.map((trace) => trace.requirement_id));
    const required_ids = (assignment.required_ids || []).filter((id) => !carried.has(id));
    const requirement_ids = (assignment.requirement_ids || []).filter((id) => !doneRequirements.has(id));
    return { digests, carried_ids: [...carried], carried_checked, carried_traces, required_ids, requirement_ids, carried_all: !required_ids.length && !requirement_ids.length && (carried.size > 0 || doneRequirements.size > 0) };
  } catch { return none; }
}

// carryPlan applied to a full assignment: what the shards are cut from.
export async function carriedAssignment(args) {
  const plan = await carryPlan(args);
  const { assignment } = args;
  return { plan, assignment: plan.carried_ids.length || plan.carried_traces.length ? { ...assignment, required_ids: plan.required_ids, requirement_ids: plan.requirement_ids, carried_ids: plan.carried_ids } : assignment };
}

// Carried ok entries and traces recorded on the starts of the current snapshot's reviewers, merged into the review for audit and coverage.
function withCarried(review, starts) {
  const checked = new Map((review.checked || []).map((entry) => [entry.id, entry]));
  const traces = new Map((review.traces || []).map((trace) => [trace.requirement_id, trace]));
  const carried = [];
  for (const start of starts) {
    for (const entry of start?.carried_checked || []) if (!checked.has(entry.id)) { checked.set(entry.id, entry); carried.push(entry.id); }
    for (const trace of start?.carried_traces || []) if (!traces.has(trace.requirement_id)) { traces.set(trace.requirement_id, trace); carried.push(trace.requirement_id); }
  }
  if (!carried.length) return { review, carried: [] };
  const merged = { ...review, checked: [...checked.values()] };
  if (Array.isArray(review.traces) || traces.size) merged.traces = [...traces.values()];
  return { review: merged, carried: [...new Set(carried)] };
}

// Claims a review shard for a starting reviewer: the lowest unclaimed shard, created atomically per snapshot.
// Returns null (deny) when nothing is claimable: settled shards are not re-run on an unchanged snapshot.
const STALE_CLAIM_MS = 15 * 60 * 1000;
export async function claimReviewShard({ session, executionId, snapshot, agentId, shardCount, prefer = [], done = [], second = [], single = false }) {
  // `single`: one range bundle is claimed like several, so a second reviewer never reads the bundle another one is reading.
  if (!(shardCount > 1) && !(single && shardCount === 1)) return 1;
  const safe = (v) => String(v).replace(/[^A-Za-z0-9._-]/g, '_');
  const dir = join(session, 'runtime/executions', executionId, 'review-shards', safe(snapshot));
  const mine = (k) => join(dir, `${k}.${safe(agentId)}`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const claimed = (names) => new Set(names.map((name) => Number(name.split('.')[0])));
    // Shards nobody claimed come first, so a narrowed re-claim never starves them. Shards with a settled result for this snapshot are never handed out again, and an in-flight shard is never handed out twice.
    const finished = new Set(done);
    const narrowed = new Set(prefer.map(({ shard }) => shard));
    for (let k = 1; k <= shardCount; k += 1) {
      if (claimed(await readdir(dir)).has(k) || finished.has(k) || narrowed.has(k)) continue;
      try { await writeFile(join(dir, `${k}.claim`), '', { flag: 'wx', mode: 0o600 }); await writeFile(mine(k), '', { mode: 0o600 }); return k; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    // A shard with unverified ids is claimed again once per attempt, so parallel reviewers get distinct shards.
    for (const { shard: k, attempt } of prefer) {
      try { await writeFile(join(dir, `${k}.n${attempt}`), '', { flag: 'wx', mode: 0o600 }); await writeFile(mine(k), '', { mode: 0o600 }); return k; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    // One second-opinion full re-run is allowed for a shard whose only valid stop on this snapshot is `revise`.
    for (const k of second) {
      try { await writeFile(join(dir, `${k}.second`), '', { flag: 'wx', mode: 0o600 }); await writeFile(mine(k), '', { mode: 0o600 }); return k; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    // A claimed shard with no settled result is claimable again when every claimer has stopped or its newest claim is stale.
    const marker = /^(claim|second|n\d+|r\d+|t\d+)$/;
    const log = await readFile(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => '');
    const stopped = new Set(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter((e) => e?.agent_type === 'tactical_contract_reviewer' && e.event === 'SubagentStop').map((e) => safe(e.agent_id)));
    for (let k = 1; k <= shardCount; k += 1) {
      if (finished.has(k) || second.includes(k)) continue;
      const own = (await readdir(dir)).filter((name) => name.startsWith(`${k}.`));
      const agents = own.map((name) => name.slice(`${k}.`.length)).filter((name) => !marker.test(name));
      if (!agents.length) continue;
      const newest = Math.max(...await Promise.all(own.map(async (name) => (await stat(join(dir, name))).mtimeMs)));
      const stops = agents.filter((name) => stopped.has(name)).length;
      const token = stops === agents.length ? `r${stops}` : Date.now() - newest > STALE_CLAIM_MS ? `t${Math.floor(newest)}` : null;
      if (!token) continue;
      try { await writeFile(join(dir, `${k}.${token}`), '', { flag: 'wx', mode: 0o600 }); await writeFile(mine(k), '', { mode: 0o600 }); return k; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return null;
  } catch { return 1; }
}

// The one validation of a reviewer result, shared by the finish gate and the record written when the reviewer stops.
// Returns the parsed review, or `problem` with its `reason`. Snapshot freshness is checked by the gate only.
const AS_ID = /^AS-\d+$/;
// A record value starts with its form and may add a short note or more names after a space or , ; / ·; none/missing stay exact words.
// A place a record value may name: a step (optionally of a named method), a path or D<n> document line, or a design row id with an optional member.
const PLACE = String.raw`(?:steps? (?:[\p{L}_][\p{L}\p{N}_]* )?\d+(?:-\d+)?|[^\s:,;]+:\d+(?:-\d+)?|[A-Z]{1,5}-\d+(?:\.[\p{L}\p{N}_]+)*(?:\(\))?)`;
const TAIL = String.raw`(?:[\s,;/·].*)?`;
const FLOW_FROM = new RegExp(String.raw`^(?:(?:input|${PLACE}|[\p{L}_][\p{L}\p{N}_-]*(?:[.#:][\p{L}\p{N}_-]+)*(?:\(\))?)${TAIL}|none)$`, 'u');
const idsIn = (text) => String(text || '').match(/\b[A-Z]{2,}-\d+\b/g) || [];
const tagged = (finding, tag) => String(finding?.summary || '').trimStart().startsWith(`[${tag}]`);
const flowNone = (entry) => Array.isArray(entry?.flow) && entry.flow.some((item) => item?.from === 'none');
const procLevel = (start) => start.checked_procedures === 2 ? 2 : start.checked_procedures === true ? 1 : 0;
// Model and method names may be written in the project's language, with spaces in the model name (RuntimeTurn.근거판정기록,
// 평가 자료.원문대조승인), so Model.method takes any letters and a model of up to four words.
const BY = new RegExp(String.raw`^(?:(?:${PLACE}|[\p{L}_][\p{L}\p{N}_]*(?: [\p{L}\p{N}_]+){0,3}(?:\.[\p{L}\p{N}_]+)+(?:\(\))?)${TAIL}|none)$`, 'u');
const FOUND = /^(?:(?:new|[^\s:,;]+:\d+)(?:[\s,;/·].*)?|missing|unfit: [^\s:,;]+:\d+[\s,;/·]+\S.*)$/u;
const hasVal = (entry, field, key, bad) => Array.isArray(entry?.[field]) && entry[field].some((item) => typeof item?.[key] === 'string' && bad(item[key]));
const stateNone = (entry) => hasVal(entry, 'state', 'by', (v) => v === 'none');
const failNone = (entry) => hasVal(entry, 'failures', 'handled', (v) => v === 'none');
// "unfit": the reused symbol exists, but not with the contract the design relies on.
const existMissing = (entry) => hasVal(entry, 'existing', 'found', (v) => v === 'missing' || v.startsWith('unfit: '));
const callsNo = (entry) => Array.isArray(entry?.calls) && entry.calls.some((item) => typeof item?.match === 'string' && item.match.startsWith('no'));

// The records one non-unchanged checked entry needs; the validator and the assignment skeleton both read this.
export function symbolFoundFor(assignment) {
  return Object.fromEntries(assignment.required_ids.map((id) => [id, Object.fromEntries((assignment.symbol_facts || []).filter((f) => codeIdentifiers([id]).includes(f.symbol)).map((f) => [f.symbol, f.found]))]).filter(([, v]) => Object.keys(v).length));
}
export function requiredRecords(start, id) {
  const labels = start.caller_labels && typeof start.caller_labels === 'object' ? start.caller_labels : {};
  const facts = start.symbol_found && typeof start.symbol_found === 'object' ? start.symbol_found : {};
  const own = facts[id] && typeof facts[id] === 'object' ? facts[id] : {};
  const as = AS_ID.test(id);
  const two = procLevel(start) === 2;
  return { flow: as, state: as && two, failures: as && two, existing: two ? Object.keys(own) : [], calls: Array.isArray(labels[id]) ? labels[id] : [] };
}

// Result file written ahead for a design-mode shard reviewer: every slot it must judge, none of them judged.
export const UNFILLED = '__FILL__';

// A reply sent back for its form comes back corrected in form only: a finding keeps the owner stage it was first given. A reviewer that
// changed the tag to get past the record check also moved the finding to requirements, and the stage was blocked for a defect it had fixed.
export function keepFindingOwners(before, after) {
  try {
    const old = JSON.parse(before), now = JSON.parse(after), owners = new Set(DESIGN_OWNERS);
    const plain = (finding) => String(finding?.summary || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const first = new Map((old.findings || []).filter((f) => plain(f) && owners.has(f.owner_stage)).map((f) => [plain(f), f.owner_stage]));
    let changed = false;
    for (const finding of now.findings) { const owner = first.get(plain(finding)); if (owner && finding.owner_stage !== owner) { finding.owner_stage = owner; changed = true; } }
    return changed ? JSON.stringify(now) : after;
  } catch { return after; }
}
const RECORD_KEYS = { flow: ['value', 'from'], calls: ['at', 'match'], state: ['change', 'by'], failures: ['port', 'handled'], existing: ['symbol', 'found'] };
const blank = (keys, known = {}) => Object.fromEntries(keys.map((key) => [key, known[key] ?? UNFILLED]));
export function reviewResultTemplate(start) {
  const checked = (start.required_ids || []).map((id) => {
    const need = requiredRecords(start, id);
    const entry = { id, result: UNFILLED, evidence: UNFILLED, paths: [UNFILLED] };
    for (const field of ['flow', 'state', 'failures']) if (need[field]) entry[field] = [blank(RECORD_KEYS[field])];
    if (need.calls.length) entry.calls = need.calls.map((at) => blank(RECORD_KEYS.calls, { at }));
    if (need.existing.length) entry.existing = need.existing.map((symbol) => blank(RECORD_KEYS.existing, { symbol, found: start.symbol_found[id][symbol]?.[0] }));
    return entry;
  });
  const traces = (start.requirement_ids || []).map((requirement_id) => ({ requirement_id, path: UNFILLED, evidence: UNFILLED }));
  return `${JSON.stringify({ verdict: UNFILLED, findings: [], checked, traces }, null, 2)}\n`;
}
export const reviewTemplateInstruction = (path) => `The result file ${path} already exists with every slot still empty. Judge every id first, then write that file once, in a single call that replaces it with the complete object. Do not open or print it, before or after: "records to fill" lists its slots, and Harness checks it when you finish and names whatever is missing. flow, state and failures take one item per value, change or port (state and failures may be []). existing[].found is the location in symbol_facts unless you saw that it is wrong. An entry you mark unverified or unchanged needs only result, evidence and paths. A file with any "${UNFILLED}" left is rejected.`;

const unfilledIn = (value, at = '') => value === UNFILLED ? [at]
  : Array.isArray(value) ? value.flatMap((item, i) => unfilledIn(item, `${at}[${(typeof item === 'object' && (item?.at ?? item?.symbol)) || i}]`))
    : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => unfilledIn(item, at ? `${at}.${key}` : key)) : [];

// Removes what a template reviewer need not fill, then splits off the entries and traces still holding unfilled slots.
function splitUnfilled(review) {
  const lines = [], ids = new Set(), requirements = new Set();
  if (review?.verdict === UNFILLED) lines.push('verdict: unfilled.');
  const keep = (list, key, seen) => !Array.isArray(list) ? list : list.filter((item) => {
    if (key === 'id' && (item?.result === 'unverified' || item?.result === 'unchanged')) {
      for (const field of Object.keys(RECORD_KEYS)) delete item[field];
      if (Array.isArray(item.paths)) item.paths = item.paths.filter((path) => path !== UNFILLED);
    }
    const slots = unfilledIn(item);
    if (!slots.length) return true;
    seen.add(item?.[key]);
    lines.push(`${item?.[key]}: unfilled ${slots.join(', ')}.`);
    return false;
  });
  const checked = keep(review?.checked, 'id', ids), traces = keep(review?.traces, 'requirement_id', requirements);
  return { lines, ids, requirements, rest: lines.length ? { ...review, checked, traces } : review };
}

// Unambiguous shape slips are read as meant: a two-element array for a two-key item, and a source path without its line.
const BARE_PATH = /^(?!docs\/)[^\s:,;]*\/[^\s:,;]*\.(?!md(?![A-Za-z0-9]))[A-Za-z0-9]+(?=$|[\s,;·])/u;
function normalizeRecords(review, start) {
  if (!Array.isArray(review?.checked)) return;
  const found = Object.assign({}, ...Object.values(start.symbol_found || {}).filter((v) => v && typeof v === 'object'));
  for (const entry of review.checked) {
    if (typeof entry?.result === 'string') entry.result = entry.result.trim().toLowerCase().replace(/\.$/, '');
    for (const [field, keys] of Object.entries(RECORD_KEYS)) {
      if (!Array.isArray(entry?.[field])) continue;
      entry[field] = entry[field].map((item) => Array.isArray(item) && item.length === 2 ? { [keys[0]]: item[0], [keys[1]]: item[1] } : item);
    }
    for (const item of Array.isArray(entry?.existing) ? entry.existing : []) {
      const path = typeof item?.found === 'string' ? item.found.match(BARE_PATH)?.[0] : null;
      const hit = path && found[item.symbol]?.find((location) => location.replace(/:\d+$/, '') === path || location.replace(/:\d+$/, '').endsWith(`/${path}`));
      if (hit) item.found = item.found.replace(path, hit);
    }
  }
}
const hasKeys = (item, keys) => Boolean(item) && keys.every((key) => Object.hasOwn(item, key));

// Procedure records for C-FLOW (AS flow) and C-CALL (caller coverage); returns every problem (one per line) or null. Unchanged entries are exempt.
function procedureProblem(review, start) {
  if (!Array.isArray(review.checked)) return null;
  const facts = start.symbol_found && typeof start.symbol_found === 'object' ? start.symbol_found : {};
  const all = Object.assign({}, ...Object.values(facts).filter((v) => v && typeof v === 'object'));
  const blocking = (tag, id) => review.findings.some((f) => findingCategory(f) === 'blocking' && tagged(f, tag) && String(f.summary).includes(id));
  const problems = [];
  for (const entry of review.checked) {
    // An unverified entry claims no procedure: demanding records for it only made reviewers invent them.
    if (!entry || entry.result === 'unchanged' || entry.result === 'unverified') continue;
    const need = requiredRecords(start, entry.id);
    const add = (p) => { if (p) problems.push(p); };
    if (need.flow) {
      add((() => {
        const flow = entry.flow;
        if (!Array.isArray(flow) || !flow.length) return `${entry.id} needs a non-empty flow: [{value, from}] listing the values its business result depends on and where each is produced (C-FLOW).`;
        const badItems = flow.filter((item) => !hasKeys(item, RECORD_KEYS.flow) || typeof item.value !== 'string' || !item.value.trim() || typeof item.from !== 'string' || !FLOW_FROM.test(item.from));
        if (badItems.length) return badItems.map((item) => `${entry.id} has an invalid flow item ${JSON.stringify(item)}; from is "input", "step <n>", "<path>:<line>", a named provider such as "SessionRepository.find", or "none".`).join('\n');
        if (flowNone(entry)) {
          if (entry.result === 'ok') return `${entry.id} is marked ok but a flow value has from "none"; mark it gap with a blocking "[C-FLOW]" finding naming ${entry.id}.`;
          if (!blocking('C-FLOW', entry.id)) return `${entry.id} has a flow value from "none" but no blocking finding whose summary starts "[C-FLOW]" and names ${entry.id}.`;
        }
        return null;
      })());
    }
    if (procLevel(start) === 2) {
      const list = (field, keys, ok, hint, tag, isNone, needed) => {
        const arr = entry[field];
        if (!Array.isArray(arr)) return needed ? `${entry.id} needs ${field}: [{${keys.join(', ')}}] (${tag}); ${hint}.` : null;
        const badItems = arr.filter((item) => !hasKeys(item, keys) || keys.some((k) => typeof item[k] !== 'string' || !item[k].trim()) || !ok(item));
        if (badItems.length) return badItems.map((item) => `${entry.id} has an invalid ${field} item ${JSON.stringify(item)}; ${hint}.`).join('\n');
        if (isNone(entry)) {
          if (entry.result === 'ok') return `${entry.id} is marked ok but a ${field} item records "none"/"missing"/"unfit"; mark it gap with a blocking "[${tag}]" finding naming ${entry.id}.`;
          if (!blocking(tag, entry.id)) return `${entry.id} has a ${field} item recorded "none"/"missing"/"unfit" but no blocking finding whose summary starts "[${tag}]" and names ${entry.id}.`;
        }
        return null;
      };
      if (need.state) add(list('state', ['change', 'by'], (i) => BY.test(i.by) || BARE_PATH.test(i.by), 'by is "Model.method", "step <n>", "<path>:<line>" or "none"; [] only if the row changes no state', 'C-STATE', stateNone, true));
      if (need.failures) add(list('failures', ['port', 'handled'], () => true, 'handled is the named failure plus what happens to existing state with "<path>:<line>", or "none"; [] only if the row calls no port', 'C-FAIL', failNone, true));
      add(list('existing', ['symbol', 'found'], (i) => (FOUND.test(i.found) || BARE_PATH.test(i.found)) && !((/:\d+$/.test(i.found) || BARE_PATH.test(i.found)) && Array.isArray(all[i.symbol]) && !all[i.symbol].length), 'found is "<source path>:<line>" (never for a symbol whose symbol_facts says found []), "new", "missing" or "unfit: <source path>:<line> <what differs>"', 'C-EXISTING', existMissing, need.existing.length > 0));
    }
    const want = need.calls;
    if (want.length) {
      const calls = entry.calls;
      if (!Array.isArray(calls)) add(`${entry.id} needs calls: [{at, match}] covering ${want.join(', ')} (C-CALL).`);
      else {
        // Name each wanted caller by its label: a bare "D<n>:<line>" means that label, and a note after "yes" changes nothing.
        for (const item of calls) {
          if (typeof item?.match === 'string' && /^yes\s*(?:$|[:;,.(—-])/.test(item.match)) item.match = 'yes';
          if (typeof item?.at !== 'string' || want.includes(item.at)) continue;
          const ref = item.at.trim().match(/^D\d+:\d+/)?.[0];
          const named = ref ? want.filter((label) => label.split(' ')[0] === ref) : [];
          if (named.length === 1) item.at = named[0];
        }
        const valid = (item) => hasKeys(item, RECORD_KEYS.calls) && typeof item.at === 'string' && typeof item.match === 'string' && (item.match === 'yes' || /^(?:no|n\/a): \S/.test(item.match));
        // A malformed item that stands for no wanted caller and reports no difference covers nothing and blocks nothing.
        const bad = calls.filter((item) => !valid(item) && (want.includes(item?.at) || String(item?.match).startsWith('no')));
        const missing = want.filter((label) => !calls.some((item) => item?.at === label));
        for (const item of bad) add(`${entry.id} has an invalid calls item ${JSON.stringify(item)}; match is "yes", "no: <what differs>" or "n/a: <why that line is not a call of this id>".`);
        if (missing.length) add(`${entry.id} calls do not cover ${missing.join(', ')}.`);
        // A blocking finding that names the calling row already reports the mismatch, whichever id it was filed under.
        const reported = (item) => (String(item.at).match(/\b[A-Z]+-\d+\b/g) || []).some((caller) => blocking('C-CALL', caller));
        const unreported = calls.filter((item) => String(item?.match).startsWith('no') && !reported(item));
        if (!bad.length && !missing.length && callsNo(entry) && unreported.length) {
          if (entry.result === 'ok') add(`${entry.id} is marked ok but a call has match "no"; mark it gap with a blocking "[C-CALL]" finding naming ${entry.id}.`);
          else if (!blocking('C-CALL', entry.id)) add(`${entry.id} has a call with match "no" but no blocking finding whose summary starts "[C-CALL]" and names ${entry.id}.`);
        }
      }
    }
  }
  return problems.length ? problems.join('\n') : null;
}

// A blocking finding is only a verdict through a procedure record; one judgment per row that passed design review unchanged.
function downgradeProcedures(review, start, mode) {
  if (!Array.isArray(review.findings)) return review;
  const checked = Array.isArray(review.checked) ? review.checked : [];
  const recorded = (tag, summary) => checked.some((entry) => entry && String(summary).includes(entry.id) && ({ 'C-FLOW': flowNone, 'C-CALL': callsNo, 'C-STATE': stateNone, 'C-FAIL': failNone, 'C-EXISTING': existMissing })[tag](entry));
  const passed = new Set(mode === 'interface' && Array.isArray(start.design_passed_ids) ? start.design_passed_ids : []);
  let changed = false;
  const findings = review.findings.map((finding) => {
    if (findingCategory(finding) !== 'blocking') return finding;
    const note = (text) => { changed = true; return { ...finding, category: 'nonblocking', rationale: `${finding.rationale} (${text})` }; };
    for (const tag of procLevel(start) === 2 ? ['C-FLOW', 'C-CALL', 'C-STATE', 'C-FAIL', 'C-EXISTING'] : ['C-FLOW', 'C-CALL']) if (tagged(finding, tag) && !recorded(tag, finding.summary)) return note('no procedure record');
    if (canonicalStageId(finding.owner_stage) === 'tactical-design') {
      const ids = [...new Set(idsIn(`${finding.summary} ${finding.evidence}`))];
      if (ids.length && ids.every((id) => passed.has(id))) return note('passed tactical-design review, unchanged');
    }
    return finding;
  });
  if (!changed) return review;
  const next = { ...review, findings };
  const open = findings.some((f) => findingCategory(f) !== 'nonblocking');
  if (!open && review.verdict === 'revise' && !checked.some((e) => e?.result === 'gap' || e?.result === 'unverified')) next.verdict = 'pass';
  return next;
}

// Ids of `ids` that passed an earlier design-mode review and whose design digest is unchanged now.
export async function designPassedIds({ root, snapshot, ledger, ids, digests, legacy }) {
  try {
    const { byId } = await priorReviewResults({ root, snapshot, ledger, mode: 'design', onlyMode: 'design' });
    return ids.filter((id) => { const prior = byId.get(id); return prior?.entry.result === 'ok' && sameInputs(prior.start, id, { digests, legacy }); });
  } catch { return []; }
}

// Exact caller labels per id ("D1:426 AS-20"), the same labels the assignment text shows.
export function callerLabels(callers) {
  const entries = Object.entries(callers || {});
  const paths = [...new Set(entries.flatMap(([, list]) => list.map((c) => c.path)))];
  return Object.fromEntries(entries.map(([id, list]) => [id, list.map((c) => `D${paths.indexOf(c.path) + 1}:${c.line} ${c.caller_id}`)]));
}

export function checkReview({ start, stop, ledger, mode }) {
  const bad = (problem, reason = 'INVALID') => ({ problem, reason });
  if (!start || !start.agent_id || !start.session_id || start.session_id !== stop.session_id || start.forked || stop.forked || stop.provenance_verified !== true || !start.contract_snapshot || start.contract_snapshot !== stop.contract_snapshot) return bad('The independent reviewer was not fresh or the reviewed design/source changed during review; run it again.', 'UNVERIFIED');
  let review; try { review = JSON.parse(stop.result); } catch { return bad('The independent reviewer returned invalid JSON; run it again.'); }
  const template = Boolean(start.result_template);
  const split = template ? splitUnfilled(review) : { lines: [], ids: new Set(), requirements: new Set(), rest: review };
  review = split.rest;
  normalizeRecords(review, start);
  const unfinished = split.lines.length > 0;
  // Executions prepared before the coverage ledger keep the two-key shape.
  const legacyLedger = ledger && !Array.isArray(start.requirement_ids);
  const owners = new Set(mode === 'design' ? DESIGN_OWNERS : ['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface']);
  if (!review || Object.keys(review).sort().join(',') !== (ledger ? legacyLedger ? 'checked,findings,verdict' : 'checked,findings,traces,verdict' : 'findings,verdict') || ![...(unfinished ? [UNFILLED] : []), 'pass', 'revise'].includes(review.verdict) || !Array.isArray(review.findings) || review.findings.some((finding) => !validTacticalFinding(finding, owners))) return bad('The independent reviewer returned an invalid verdict; run it again.');
  if (procLevel(start)) review = downgradeProcedures(review, start, mode);
  if (Array.isArray(start.reopen_scope_ids)) review = downgradeOutOfScope(review, start.reopen_scope_ids);
  const unresolvedFindings = review.findings.filter((finding) => findingCategory(finding) !== 'nonblocking');
  // Only the safe direction: a pass that carries an open finding is a revise; a revise is never turned into a pass.
  const raisedVerdict = review.verdict === 'pass' && unresolvedFindings.length > 0;
  if (raisedVerdict) review = { ...review, verdict: 'revise' };
  const unrecorded = review.findings.filter((finding) => String(finding.rationale).endsWith('(no procedure record)')).map((finding) => `\nThe blocking finding "${finding.summary}" counts as nonblocking: its procedure tag has no matching record. In the checked entry of the id it names, record what you found ("none" in flow, state or failures, a match starting "no" in calls, "missing" or "unfit: <path>:<line> <what differs>" in existing), or remove the tag from the summary if the finding is not about that record.`);
  const inconsistent = review.verdict === 'revise' && !unresolvedFindings.length ? `The independent reviewer returned a verdict inconsistent with its blocking or needs-verification findings.${unrecorded.join('')}` : null;
  const judged = unfinished ? { ...start, required_ids: (start.required_ids || []).filter((id) => !split.ids.has(id)), requirement_ids: Array.isArray(start.requirement_ids) ? start.requirement_ids.filter((id) => !split.requirements.has(id)) : start.requirement_ids } : start;
  const incomplete = ledger ? ledgerProblem(review, judged, { raisedVerdict, unfinished }) : null;
  const open = [...split.lines, incomplete].filter(Boolean).join('\n');
  if (open) { const detail = `The reviewer's coverage ledger is incomplete:${open.includes('\n') ? '\n' : ' '}${groupedProblems(open)}${inconsistent ? `\n${inconsistent}` : ''}`; return { ...bad(`${detail} Run a fresh reviewer again.`, 'INCOMPLETE'), detail, partial: review }; }
  if (inconsistent) return bad(inconsistent);
  return { review, unresolvedFindings, raisedVerdict };
}

// Scope records are advisory only: the snapshot freshness check remains the hard gate.
// Design and interface reviews keep independent records because they review different document sets.
export async function recordReview({ root, planSetId, executionId, draft, mode, stop, review, carriedIds = [], carriedAll = false }) {
  const at = stop.timestamp || stop.recorded_at || new Date().toISOString();
  const common = { root, planSetId, contractSnapshot: stop.contract_snapshot, verdict: review.verdict, findings: review.findings, at, carriedIds, carriedAll };
  if (mode === 'design') await recordTacticalDesignReview({ ...common, executionId, reviewId: `${stop.agent_id}:${stop.session_id}:${digest(stop.result)}` });
  else await recordTacticalReviewSections({ ...common, executionId: draft ? executionId : null, snapshotExecutionId: executionId });
}

// Called when the reviewer stops, so a review is remembered even if the execution never reaches its finish gate.
// An invalid or incomplete review writes nothing.
export async function recordTacticalReviewOnStop({ root, executionId, start, stop }) {
  const { ledger, mode, planSetId } = await executionReviewInfo(root, executionId);
  if (!planSetId || start?.range_bundle_digest) return;
  const { review, problem } = checkReview({ start, stop, ledger, mode });
  if (problem) return;
  if (!(start?.shard_count > 1)) return recordReview({ root, planSetId, executionId, draft: true, mode, stop, review });
  // A later shard must not erase the findings of an earlier shard of the same snapshot: record the merge of the latest valid shards.
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const others = shardEntries(events, stop.contract_snapshot).entries.filter((entry) => entry.shard !== start.shard && entry.stop.agent_id !== stop.agent_id)
    .map((entry) => checkReview({ start: entry.start, stop: entry.stop, ledger, mode })).filter((r) => !r.problem).map((r) => r.review);
  const merged = mergeReviews([review, ...others]);
  await recordReview({ root, planSetId, executionId, draft: true, mode, stop: { ...stop, result: JSON.stringify(merged) }, review: merged });
}

function findingCategory(finding) { return finding?.category || 'blocking'; }
export function validTacticalFinding(finding, owners) {
  if (!finding || typeof finding.owner_stage !== 'string' || !(owners.has(finding.owner_stage) || owners.has(canonicalStageId(finding.owner_stage)))) return false;
  const keys = Object.keys(finding).sort().join(',');
  // Old execution results remain blocking by definition; a legacy finding can never be silently reclassified.
  if (keys === 'dependency_gap,owner_stage') return typeof finding.dependency_gap === 'string' && Boolean(finding.dependency_gap.trim());
  if (keys !== 'category,evidence,owner_stage,rationale,summary' || !['blocking', 'needs_verification', 'nonblocking'].includes(finding.category)) return false;
  return ['evidence', 'rationale', 'summary'].every((key) => typeof finding[key] === 'string' && finding[key].trim().length > 0);
}

export async function executionReviewInfo(root, executionId) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const found = await findExecutionInput(root, executionId).catch(() => null);
  // The plan set is in the input context, or else in the worktree record the input points to (the same lookup as the SubagentStart hook).
  const planSetId = found ? await (await import('./execution-input.mjs')).planSetIdOf(found.input) : undefined;
  return { ledger: found?.input.context?.tactical_contract_review_ledger === true, mode: found?.input.skill === 'tactical-design' ? 'design' : 'interface', planSetId };
}

// Returns a message naming what is wrong with the `checked` ledger, or null when it is complete and consistent with the verdict.
function ledgerProblem(review, start, { raisedVerdict = false, unfinished = false } = {}) {
  const required = Array.isArray(start.required_ids) ? start.required_ids : [];
  const unchangeable = new Set(start.scope_mode === 'incremental' && Array.isArray(start.unchangeable_ids) ? start.unchangeable_ids : []);
  if (!Array.isArray(review.checked)) return 'checked must be an array.';
  const byId = new Map();
  const invalid = [];
  const wantKeys = (start.checked_paths === true ? 'evidence,id,paths,result' : start.checked_evidence === true ? 'evidence,id,result' : 'id,result').split(',');
  const problemOf = (entry) => {
    const id = entry?.id ?? JSON.stringify(entry);
    if (!entry || typeof entry !== 'object') return `${id}: entry must be an object with exactly {${wantKeys.join(', ')}}.`;
    const keys = Object.keys(entry).filter((k) => !['flow', 'calls', 'state', 'failures', 'existing'].includes(k));
    const missingKeys = wantKeys.filter((k) => !keys.includes(k));
    const extraKeys = keys.filter((k) => !wantKeys.includes(k));
    if (missingKeys.length || extraKeys.length) return `${id}: ${[missingKeys.length ? `missing keys ${missingKeys.join(', ')}` : '', extraKeys.length ? `extra keys ${extraKeys.join(', ')}` : ''].filter(Boolean).join('; ')}; entries need exactly {${wantKeys.join(', ')}}.`;
    if (start.checked_paths === true && (!Array.isArray(entry.paths) || entry.paths.some((p) => typeof p !== 'string'))) return `${id}: paths must be an array of strings.`;
    if (start.checked_evidence === true && (typeof entry.evidence !== 'string' || !entry.evidence.trim())) return `${id}: evidence must be a non-empty string.`;
    if (typeof entry.id !== 'string') return `${id}: id must be a string.`;
    if (!['ok', 'gap', 'unverified', 'unchanged'].includes(entry.result)) return `${id}: result must be ok, gap or unverified.`;
    if (entry.result === 'unverified' && start.checked_evidence !== true) return `${id}: result 'unverified' is not allowed in this review.`;
    if (entry.result === 'unchanged' && !unchangeable.has(entry.id)) return `${id}: result 'unchanged' is allowed only for ids of unchanged sections in an incremental review.`;
    return null;
  };
  for (const entry of review.checked) {
    const problem = problemOf(entry);
    if (problem) invalid.push(problem);
    else byId.set(entry.id, entry.result);
  }
  const procedure = procLevel(start) ? procedureProblem(review, start) : null;
  const listed = new Set(review.checked.map((entry) => entry?.id));
  const missing = required.filter((id) => !listed.has(id));
  const all = [invalid.length ? `invalid checked entries: ${invalid.join(' ')}` : '', procedure, missing.length ? `missing ids ${missing.join(', ')}.` : ''].filter(Boolean);
  const gaps = [...byId.values()].includes('gap');
  const unverified = [...byId.values()].includes('unverified');
  // The verdict is compared with the entries only once every entry is readable.
  if (!unfinished && !invalid.length && !missing.length) {
    if (review.verdict === 'pass' && gaps) all.push('verdict pass while an id is marked gap.');
    if (review.verdict === 'revise' && !raisedVerdict && !gaps && !unverified) all.push('verdict revise while no id is marked gap.');
  }
  const done = () => all.length ? all.join('\n') : null;
  if (!Array.isArray(start.requirement_ids)) return done(); // Legacy ledger admission had no requirement_ids or trace contract.
  const requiredRequirements = start.requirement_ids;
  if (!Array.isArray(review.traces)) { all.push('traces must be an array with one end-to-end path per required requirement.'); return done(); }
  const traces = new Map(), badTraces = [];
  for (const trace of review.traces) {
    if (!hasKeys(trace, ['evidence', 'path', 'requirement_id'])
      || typeof trace.requirement_id !== 'string' || typeof trace.path !== 'string' || !trace.path.trim()
      || typeof trace.evidence !== 'string' || !trace.evidence.trim()) badTraces.push(trace?.requirement_id ?? JSON.stringify(trace));
    else traces.set(trace.requirement_id, trace);
  }
  if (badTraces.length) all.push(`each trace needs requirement_id, path and evidence (${badTraces.join(', ')}).`);
  const missingTraces = requiredRequirements.filter((id) => !traces.has(id) && !badTraces.includes(id));
  if (missingTraces.length) all.push(`missing end-to-end traces for ${missingTraces.join(', ')}.`);
  // An incremental review requires only the affected traces; others are accepted when requirements.md has the id.
  const known = Array.isArray(start.known_requirement_ids) ? start.known_requirement_ids : requiredRequirements;
  const extraTraces = [...traces.keys()].filter((id) => !requiredRequirements.includes(id) && !known.includes(id));
  if (extraTraces.length) all.push(`traces contain unknown requirement ids ${extraTraces.join(', ')}.`);
  if (review.verdict === 'pass' && [...traces.values()].some((trace) => /(?:missing|gap|unknown|미정|누락|끊김)/i.test(trace.path))) all.push('verdict pass while a trace describes an incomplete path.');
  return done();
}

// One block per id or requirement, so the reviewer sees all of its slots together.
function groupedProblems(text) {
  const groups = new Map();
  for (const line of text.split('\n')) {
    const key = line.match(/^([^\s:]+(?: [^\s:]+)*?)(?=: | needs | has | is marked | calls )/)?.[1] ?? '';
    groups.set(key, [...(groups.get(key) || []), line]);
  }
  return [...groups.values()].flat().join('\n');
}

// What Harness hands the reviewer at start, independent of the caller's prompt: documents, scope, every id it must mark, and the output shape.
const CODE_RESEARCH_ITEM = 3000, CODE_RESEARCH_TOTAL = 12000;
// Recorded results of this execution's code_researcher subagents, newest first and bounded. Unverified hints only; never throws.
export async function codeResearchHints({ root, executionId }) {
  try {
    const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8');
    const results = [];
    const denied = new Set();
    for (const line of log.split('\n').filter(Boolean)) { try { const e = JSON.parse(line); if (e.event === 'SubagentStart' && e.denied === true) denied.add(e.agent_id); } catch { /* skip */ } }
    for (const line of log.split('\n').filter(Boolean).reverse()) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!denied.has(e?.agent_id) && e?.agent_type === 'code_researcher' && e.event === 'SubagentStop' && typeof e.result === 'string' && e.result.trim()) results.push(e.result.trim());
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

export async function tacticalReviewAssignment({ root, planSetId, executionId, mode = 'interface', withFacts = true }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode });
  // A stage reopened for an upstream gap gets a full review of every id, with that gap as a previous finding to re-check.
  const reopened = await reopenGaps({ root, executionId });
  const { scope, affected } = reopened
    ? { scope: { ...(mode === 'design' ? fullDesignScope() : fullScope()), previous_findings: reopened }, affected: null }
    : mode === 'design'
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
  // A scoped reopen rerun reviews only the scope ids; the other rows are carried unchanged.
  const reopen_scope_ids = await reopenScopeIds({ root, executionId });
  // Rows the worker changed outside the scope (found live, so a reviewer started before submission sees them) are reviewed too.
  const scope_extensions = reopen_scope_ids ? await scopeExtensions({ root, executionId }) : [];
  const inScope = new Set([...(reopen_scope_ids || []), ...scope_extensions.map((e) => e.id).filter(Boolean)]);
  const required_ids = [...new Set([...(reopen_scope_ids ? required.filter((id) => inScope.has(id)) : required), ...previous])];
  if (reopen_scope_ids) for (const id of required) if (!inScope.has(id)) unchangeable.push(id);
  const contract = mode === 'design' ? TACTICAL_DESIGN_REVIEW_OUTPUT_CONTRACT : TACTICAL_REVIEW_OUTPUT_CONTRACT;
  const output_contract = incremental ? incrementalContract(contract) : contract;
  const checklist = checklistBlock(root, mode === 'design' ? 'tactical-design' : 'interface').join('\n');
  const code_research = await codeResearchHints({ root, executionId });
  const symbol_facts = withFacts ? await symbolFacts({ root, ids: required_ids }) : [];
  return { ...(reopen_scope_ids ? { reopen_scope_ids } : {}), ...(scope_extensions.length ? { scope_extensions } : {}), documents, scope, required_ids, unchangeable_ids: [...new Set(unchangeable)], requirement_ids, known_requirement_ids, checklist, output_contract, ...(code_research.length ? { code_research } : {}), ...(symbol_facts.length ? { symbol_facts } : {}) };
}

// Path-like tokens of an evidence string: they contain a "/" or end in a file extension; a trailing :line, #anchor, quote or punctuation is dropped.
export function evidencePaths(evidence) {
  return (String(evidence || '').match(/[A-Za-z0-9_@+\-.\/#~]+/g) || [])
    .map((token) => token.replace(/#.*$/, '').replace(/(?::\d+(?:-\d+)?)+$/, '').replace(/[.:]+$/, ''))
    .filter((token) => token && (token.includes('/') || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(token)));
}

// An ok id needs evidence naming a path that exists. When Harness finds the id's code symbol in source, that path must be a
// source file (not docs/ or Markdown): a reuse claim is verified in code, not by citing the design that makes it.
async function unevidencedOkIds({ root, review, structured = false }) {
  let tracked = null;
  const files = async () => tracked ??= (await exec('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).then((r) => r.stdout.split('\0'), () => [])).filter(Boolean);
  let names = null;
  const basenames = async () => names ??= new Set((await files()).map((p) => basename(p)));
  const abbreviated = async (token) => {
    const at = token.indexOf('/.../');
    if (at < 0) return false;
    const head = token.slice(0, at + 1), tail = token.slice(at + 4);
    return (await files()).some((p) => p.startsWith(head) && p.endsWith(tail) && p.length >= head.length + tail.length);
  };
  const ok = review.checked.filter((entry) => entry.result === 'ok');
  const facts = await symbolFacts({ root, ids: ok.map((entry) => entry.id) });
  const inSource = new Set(facts.filter((fact) => fact.found.length).map((fact) => fact.symbol));
  const isDocument = (token) => token.startsWith('docs/') || /\.md$/i.test(token);
  const unproven = [];
  const absent = new Set(facts.filter((fact) => Array.isArray(fact.found) && !fact.found.length).map((fact) => fact.symbol));
  for (const entry of ok) {
    const symbols = codeIdentifiers([entry.id]);
    // A symbol Harness finds nowhere in source is new: the design documents are its evidence, so no file path is required.
    if (symbols.length && symbols.every((symbol) => absent.has(symbol))) continue;
    const needsSource = symbols.some((symbol) => inSource.has(symbol));
    let proven = false;
    for (const token of structured ? (Array.isArray(entry.paths) ? entry.paths.filter((p) => typeof p === 'string').map((p) => p.trim().replace(/^\.\//, '')) : []) : evidencePaths(entry.evidence)) {
      if (needsSource && isDocument(token)) continue;
      if (!token.startsWith('/') && !token.split('/').includes('..') && existsSync(join(root, token))) { proven = true; break; }
      if (!token.includes('/') && (await basenames()).has(token)) { proven = true; break; }
      if (await abbreviated(token)) { proven = true; break; }
    }
    if (!proven) unproven.push(entry.id);
  }
  return unproven;
}

export const MAX_REVIEW_SEND_BACKS = 2;

async function readShardAssignment({ root, executionId, shard }) {
  for (const name of [`tactical-review-assignment-${shard}.json`, 'tactical-review-assignment.json']) {
    try { return JSON.parse(await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/${name}`, { create: false }), 'utf8')); } catch { /* try the next name */ }
  }
  return null;
}

// Where to read for each id a reviewer left unverified: its design rows, caller rows and the code Harness found for it.
const READ_LIST_CAP = 4;
function repoRelative(p) {
  const m = typeof p === 'string' && p.startsWith('/') ? /^.*?\/((?:docs|src)\/.*)$/.exec(p) : null;
  return m ? m[1] : p;
}
function capped(items) {
  const unique = [...new Set(items)];
  return unique.length > READ_LIST_CAP ? `${unique.slice(0, READ_LIST_CAP).join(', ')} (+${unique.length - READ_LIST_CAP} more)` : unique.join(', ');
}
export function unverifiedReadList(assignment, ids) {
  return ids.map((id) => {
    const rows = (assignment.locations || []).flatMap((d) => (d.ranges || []).filter((r) => (r.ids || []).includes(id)).map((r) => `${repoRelative(d.path)}:${r.from}-${r.to}`));
    const callers = (assignment.caller_locations?.[id] || []).map((c) => `${repoRelative(c.path)}:${c.line}${c.caller_id ? ` (${c.caller_id})` : ''}`);
    const code = (assignment.symbol_facts || []).filter((f) => f.id === id || codeIdentifiers([id]).includes(f.symbol)).flatMap((f) => (f.found || []).map(repoRelative));
    const parts = [rows.length && `design rows ${capped(rows)}`, callers.length && `caller rows ${capped(callers)}`, code.length && `code ${capped(code)}`].filter(Boolean);
    return `${id}: ${parts.join('; ') || 'find its row in the design documents'}`;
  });
}

export function unverifiedSendBack({ assignment, ids }) {
  return `Harness: you left these ids unverified: ${ids.join(', ')}. Open the places below and judge each id from what you read (ok with the files you opened in paths, or gap with the defect you found); do not return unverified for a place you have not opened.\n${unverifiedReadList(assignment, ids).join('\n')}`;
}
// For a checked_paths reviewer's stop: the reason to send it back in place, or null when its reply is valid and every ok id is proven.
export async function reviewerSendBack({ root, executionId, start, stop }) {
  if (start?.checked_paths !== true) return null;
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  const checked = checkReview({ start, stop, ledger, mode });
  if (checked.problem) {
    // Only a reply whose problem the reviewer can repair is sent back; invalid provenance or JSON is a plain failure.
    if (checked.reason !== 'INCOMPLETE' && checked.reason !== 'INVALID') return null;
    const entries = (Array.isArray(checked.partial?.checked) ? checked.partial.checked : []).filter((e) => e?.result === 'ok' && typeof e.id === 'string');
    const unproven = entries.length ? await unevidencedOkIds({ root, review: { checked: entries }, structured: true }) : [];
    const how = start.result_path ? `Open the source, fill exactly these slots in ${start.result_path}, then end with the short JSON.` : 'Open the source, fill exactly these slots, and reply again with exactly one corrected JSON object.';
    return `Harness: your reply was rejected: ${checked.detail || checked.problem.replace(/; run it again\.$/, '.')}${unproven.length ? `\nthese ok ids have no proof in paths: ${unproven.join(', ')}.` : ''}\n${how} Each checked entry has id, result, evidence and paths (an array of repository-relative file paths you opened). Correct only what is named above: keep every finding's meaning and owner_stage.`;
  }
  const unproven = await unevidencedOkIds({ root, review: checked.review, structured: true });
  const left = (checked.review.checked || []).filter((e) => e?.result === 'unverified').map((e) => e.id);
  if (left.length) {
    const assignment = await readShardAssignment({ root, executionId, shard: start.shard });
    if (assignment) return unverifiedSendBack({ assignment, ids: left });
  }
  if (!unproven.length) return null;
  return `Harness: these ok ids have no proof in paths: ${unproven.join(', ')}. For each, list in paths at least one existing repository-relative file you opened (for a code symbol already in source, a source file, not docs/ or .md; a symbol new in the design may list the design document), or mark the id unverified. Reply again with the complete corrected JSON object.`;
}

// A type name: starts upper case, has a lower-case letter and a second upper-case letter (VectorSearchPort, BM25SearchPort).
const isType = (word) => /^[A-Z][A-Za-z0-9]{3,}$/.test(word) && /[a-z]/.test(word) && /[A-Z].*[A-Z]/.test(word);
const isMethod = (word) => /^[a-z][A-Za-z0-9]{3,}$/.test(word);
// Code identifiers named by required ids: type names, and "Type.method" for a method after its type. Ids such as "AS-03" name none.
export function codeIdentifiers(ids) {
  const found = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || /^P\d+$/.test(id)) continue;
    for (const part of id.replace(/^\s*AS-\d+\b/, '').split(/\s+/).filter(Boolean)) {
      const tokens = part.split('.').map((token) => token.replace(/\(.*$/, '').replace(/[^A-Za-z0-9_]/g, ''));
      tokens.forEach((word, index) => {
        if (isType(word)) found.add(word);
        else if (index > 0 && isType(tokens[index - 1]) && isMethod(word)) found.add(`${tokens[index - 1]}.${word}`);
      });
    }
  }
  return [...found];
}

const SYMBOL_EXCLUDES = ['docs/', '*.md', '.io/', '.harness/', '.codex/', '.claude/'].map((p) => `:(exclude,glob)${p.endsWith('/') ? `${p}**` : `**/${p}`}`);
const DEFINITION = (symbol) => new RegExp(`\\b(?:class|interface|record|enum|struct|trait|type|fun|def|function)\\s+${symbol}\\b`);
const stem = (path) => basename(path).replace(/\.[^.]*$/, '');

// Harness-computed facts: where each identifier is found in tracked source. A "Type.method" counts only in the type's own
// file (file name = type name). Never throws; an error yields no facts.
export function symbolFacts({ root, ids }) {
  return eventFact(`symbols:${root}:${JSON.stringify(ids)}`, () => findSymbolFacts({ root, ids }));
}
async function findSymbolFacts({ root, ids }) {
  try {
    const symbols = codeIdentifiers(ids);
    if (!symbols.length) return [];
    const words = [...new Set(symbols.map((symbol) => symbol.split('.').at(-1)))];
    const { stdout } = await exec('git', ['grep', '-n', '-I', '-w', '-F', ...words.flatMap((s) => ['-e', s]), '--', '.', ...SYMBOL_EXCLUDES], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 15000 }).catch((error) => error.code === 1 ? { stdout: '' } : Promise.reject(error));
    const hits = new Map(symbols.map((s) => [s, []]));
    for (const line of stdout.split('\n')) {
      const match = /^(.+?):(\d+):(.*)$/.exec(line);
      if (!match) continue;
      for (const symbol of symbols) {
        const [type, method] = symbol.includes('.') ? symbol.split('.') : [null, symbol];
        if (type && stem(match[1]) !== type) continue;
        if (!new RegExp(`(?<![A-Za-z0-9_])${method}(?![A-Za-z0-9_])`).test(match[3])) continue;
        hits.get(symbol).push({ location: `${match[1]}:${match[2]}`, definition: !type && DEFINITION(method).test(match[3]) });
      }
    }
    return symbols.map((symbol) => {
      const list = hits.get(symbol);
      const ordered = [...list.filter((h) => h.definition), ...list.filter((h) => !h.definition)];
      return { id: symbol, symbol, found: ordered.slice(0, 3).map((h) => h.location) };
    });
  } catch { return []; }
}

export const TACTICAL_REVIEW_OUTPUT_CONTRACT = 'Reply with exactly one JSON object as your final message, no prose, no code fence: {"verdict":"pass"|"revise","findings":[{"category":"blocking"|"needs_verification"|"nonblocking","owner_stage":"<one of: requirements, domain-model, aggregate-design, application-service, context-boundary, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data, interface>","summary":"<finding or follow-up in Korean>","evidence":"<source path and exact section/symbol; state what was and was not verified>","rationale":"<why this category is correct and its consequence>"}],"checked":[{"id":"<required id>","result":"ok"|"gap"|"unverified"|"unchanged","paths":["<repository-relative file path you opened for this id>"],"evidence":"<the exact source path(s)/symbol or document section you actually opened for this id; an ok entry for an id whose symbol already exists in code must name its existing repository-relative source file, not a design document; for gap, the defect you found; for unverified, what remains to check; for unchanged, a short reason>"}],"traces":[{"requirement_id":"<required BIZ id>","path":"<requirement -> AS/caller -> port/provider -> persistence or delivered result>","evidence":"<short exact document/code path and anchor>"}]}. Procedures (Harness validates them): every checked entry of an Application Service id (AS-<n>) that is not unchanged also has "flow":[{"value":"<each value a rule judges, the row stores or returns to its caller>","from":"input"|"step <n>"|"<path>:<line>"|"none"}], e.g. {"value":"target ServiceSettings","from":"step 2"}; "none" means nothing produces it, so the entry cannot be ok and needs a blocking finding whose summary starts "[C-FLOW]" and names the id. An id listed in caller_locations also has "calls":[{"at":"<exact label, e.g. D1:426 AS-20>","match":"yes"|"no: <what differs>"}] covering every listed label; a "no" cannot be ok and needs a blocking finding starting "[C-CALL]" naming the id. A [C-FLOW]/[C-CALL] blocking finding without such a record is downgraded to nonblocking. When the assignment says so (procedures v2) an AS entry also has "state":[{"change":"<each state change, business branch, stored data the INV/EX/AC rules require>","by":"<Model.method>"|"step <n>"|"<path>:<line>"|"none"}] (e.g. {"change":"status->CLOSED","by":"Order.close"}; [] only if the row changes no state) and "failures":[{"port":"<each port/repository/external call>","handled":"<named failure, what happens to existing state, <path>:<line>>"|"none"}] (e.g. {"port":"PaymentPort.charge","handled":"Declined keeps order OPEN d.md:88"}; [] only if no port is called); an id with symbol_facts or a checked reuse claim has "existing":[{"symbol":"<name>","found":"<source path>:<line>"|"new"|"missing"|"unfit: <source path>:<line> <what differs>"}] (e.g. {"symbol":"OrderRepo.save","found":"src/repo.py:12"}; a path is invalid when symbol_facts says found []; "unfit" is a reused symbol that exists but cannot carry what the design says, while no row marks it as a changed or new contract). "none"/"missing"/"unfit" cannot be ok and needs a blocking finding starting "[C-STATE]"/"[C-FAIL]"/"[C-EXISTING]" naming the id; one without such a record is downgraded to nonblocking. checked has exactly one entry per required id; traces has exactly one grounded end-to-end path per required requirement_id. Do not stop at the first gap: inspect every requirement and every AS/port and connect each requirement to its caller, provider and persisted/delivered outcome. Cite exact document sections and source symbols; mark an id gap only for a verified defect (a contradiction, a missing provider or caller, or a reused symbol absent from source) and name what you found in its evidence. An id you did not finish verifying is "unverified" with evidence saying what remains, never gap and never a needs_verification finding; unverified ids do not change the verdict, and Harness asks a fresh reviewer for only those ids. A needs_verification finding is only for a reuse claim you searched for and found nothing or contradictory. A blocking finding is a confirmed contract violation. A needs_verification finding means required behavior cannot yet be established and always blocks completion. A nonblocking finding is a follow-up not required by the approved contract; explain why it does not block and do not mark its required id gap. Verdict revise is required when any blocking or needs_verification finding exists or any id is gap. Verdict pass is allowed only with no gap, complete traces and nonblocking findings only. "unchanged" is allowed only in an incremental review for ids of sections outside changed_sections, never for previous findings. Do not add any other keys. Each checked entry also lists paths, the repository-relative files you opened for that id: an ok entry for an id whose code symbol already exists in source lists at least one existing source file (not under docs/ and not .md); an ok entry for any other id lists at least one existing file (a design document is allowed); a code symbol that does not exist in source yet (new in the design) may list the design document; paths may be empty for gap, unverified or unchanged. evidence stays prose for humans; Harness reads only paths.';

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

// Records to fill per required id, derived from requiredRecords (the validator's own rule) and grouped by identical need.
const RECORD_FORMS = 'forms: from = input | step <n> [note] | <path>:<line> [note] | none; by = Model.method | step <n> | <path>:<line> | none; handled = <failure + effect> <path>:<line> | none; found = <path>:<line> | new | missing | unfit: <path>:<line> <what differs>; match = yes | no: <diff> | n/a: <why the line is no call>. Unchanged ids need no record. A "none"/"missing"/"unfit"/"no" value needs result gap plus a blocking [C-FLOW|C-STATE|C-FAIL|C-EXISTING|C-CALL] finding naming the id.';
export function recordsToFill(assignment) {
  const callers = assignment.caller_locations || {};
  const start = { checked_procedures: 2, caller_labels: callerLabels(callers), symbol_found: symbolFoundFor(assignment) };
  const groups = new Map();
  for (const id of assignment.required_ids || []) {
    const n = requiredRecords(start, id);
    const own = [n.flow && 'flow', n.state && 'state', n.failures && 'failures'].filter(Boolean).join(', ');
    const spec = [own, n.calls.length && `calls ${n.calls.join(' | ')}`, n.existing.length && `existing ${n.existing.join(', ')}`].filter(Boolean).join('; ');
    if (spec) groups.set(spec, [...(groups.get(spec) || []), id]);
  }
  if (!groups.size) return '';
  const paths = [...new Set(Object.values(callers).flatMap((list) => list.map((c) => c.path)))];
  return `caller_locations (rows of other ids that name an id below or its declared method/port; read those lines and check C-CALL: each input the caller passes must match the input and steps the callee row declares):\n${paths.map((path, i) => `D${i + 1}=${path}`).join('\n')}\nrecords to fill (one entry per id; calls items are {at: "<label>", match}; ${RECORD_FORMS})\n${[...groups].map(([spec, ids]) => `${ids.join(', ')}: ${spec}`).join('\n')}\n`;
}
const callerText = recordsToFill;
// The ids this reviewer must judge, with where to read each, ahead of the reopen scope and other context.
function assignedFirst(assignment) {
  const ids = assignment.required_ids || [];
  const prev = (assignment.scope?.previous_findings || []).map((f, i) => `previous finding P${i + 1}: ${typeof f === 'string' ? f : (f?.gap || f?.dependency_gap || f?.summary || JSON.stringify(f))} — judge whether the current design resolves it; P${i + 1} is not a design row or symbol (no C-EXISTING or source evidence is needed for it; give result ok or defect with design-line evidence).`);
  return (ids.length ? `Your assigned ids (judge every one; the line ranges for each are in the locations below): ${ids.join(', ')}\n` : '') + (prev.length ? `${prev.join('\n')}\n` : '');
}
// One line per topic, so that a long start context is cut between topics and the reply shape stays in the part shown first.
const contractLines = (contract) => String(contract).replace(/ (?=Procedures \(Harness validates|When the assignment says so \(procedures|"none"\/"missing"\/"unfit" cannot be ok|checked has exactly one entry|An id you did not finish|A needs_verification finding is only|Each checked entry also lists paths)/g, '\n');
// Reading, looking up and writing are one step each: every further call re-sends all that was read before it.
const bundleInstruction = ({ path, ranges, tokens }) => [
  'Work in three steps:',
  `1. Read all of ${path}, which holds the criteria, the records to fill, your design rows, the rows that call them, the requirement lines and the source declarations: sed -n '${ranges[0].join(',')}p' on that path${ranges.length > 1 ? `, and the same for ${ranges.slice(1).map((r) => r.join(',')).join(' ; ')}` : ''}. Together they return about ${tokens} tokens. Send them in one turn if the output limit of that turn, for all of them together, can be set at least that high; otherwise read one range per call with a limit of at least 10000 tokens. A cut output has to be read again.`,
  '2. Judge every id from it. Open a design document or search source only for something a judgement depends on and the file does not show; collect all such lookups and send them together in one turn.',
  '3. Write the complete result file once.',
].join('\n');
export function tacticalReviewAssignmentText(assignment, path, { bundle = null, preface = false, granularity = '' } = {}) {
  const incremental = isIncremental(assignment.scope);
  const incrementalNote = incremental
    ? 'This review is incremental: check only the changed parts. Re-check each previous finding, read the changed_sections and follow their downstream impact; when changed_requirement_ids is present, also review the AS and interface rows that cite those ids. Do not re-read or re-research unchanged source or unchanged sections; mark their ids "unchanged".'
    : '';
  const designFollowup = assignment.scope.mode === 'design' && assignment.scope.previous_findings?.length
    ? 'For every prior finding, explicitly re-check whether it is resolved against current documents and changed downstream impact. If it remains, investigate the premise behind the earlier finding and the attempted correction; state the evidence and why the prior approach did not resolve it. Do not treat repetition as proof that the finding is invalid.'
      + (incremental ? '' : ' Also inspect the complete current design for newly discovered serious gaps, including outside changed_sections.')
    : '';
  const research = assignment.code_research?.length
    ? `code_research (the stage worker's code_researcher results, newest first; UNVERIFIED hints to spot-check by searching the code yourself, never proof):\n${assignment.code_research.map((r, i) => `[${i + 1}] ${r}`).join('\n')}\n`
    : '';
  const facts = assignment.symbol_facts?.length
    ? `symbol_facts (Harness facts from searching tracked source at the current commit, documentation excluded; found [] means the symbol is not in source): ${JSON.stringify(assignment.symbol_facts.map(({ symbol, found }) => ({ symbol, found })))}\nA design claim that an existing symbol with found [] is reused or already exists is a C-EXISTING finding (blocking: the symbol does not exist) unless the design explicitly marks it as a new contract to implement. For found symbols, open the listed locations and verify signature and wiring before marking ok. Every checked entry needs evidence naming what you opened.\n`
    : '';
  const shardNote = assignment.shard_count > 1 ? `You are shard ${assignment.shard} of ${assignment.shard_count}; check only these ids exhaustively; other reviewers cover the rest.\n` : '';
  const extensionNote = assignment.scope_extensions?.length ? `The stage worker changed these rows outside the reopen scope (id @location: its declared reason):\n${assignment.scope_extensions.map((e) => `${e.id || '(no id)'}${e.where ? ` @${e.where}` : ''}: ${e.reason}`).join('\n')}\nConfirm each is needed to close the reopen gap; report an unneeded one as a finding with code SCOPE_EXTENSION_UNNEEDED.\n` : '';
  const narrowNote = assignment.narrowed ? 'An earlier reviewer left these ids unverified; verify exactly them now, and mark an id unverified again only if you still cannot finish it. An id here may have been marked ok earlier but rejected because its evidence named no existing repository file path; when it is ok, cite such a path.\n' : '';
  const carriedNote = assignment.carried_ids?.length ? `${assignment.carried_ids.length} other ids were carried from earlier verified reviews of unchanged design lines and are out of scope; do not check them.\n` : '';
  const own = `required_ids (one checked entry each): ${JSON.stringify(assignment.required_ids)}\nrequirement_ids (one end-to-end trace each): ${JSON.stringify(assignment.requirement_ids || [])}\nunchanged is allowed only for: ${JSON.stringify(incremental ? assignment.unchangeable_ids : [])}`;
  // A design reviewer gets its reading in one file: `preface` is the start of that file, `bundle` the assignment that points to it.
  if (preface) return ['=== how to judge', DESIGN_DUTY_TEXT, `scope: ${JSON.stringify(assignment.scope)}`, own.split('\n').at(-1), incrementalNote, designFollowup, assignment.checklist, granularity.trim(), '=== records', callerText(assignment), research, facts].filter(Boolean).map((part) => part.trimEnd()).join('\n');
  if (bundle) return `Harness assignment for this tactical_contract_reviewer (it wins over the caller's prompt).\n${contractLines(assignment.output_contract)}\n${shardNote}${narrowNote}${assignedFirst(assignment).replace('; the line ranges for each are in the locations below', '')}${carriedNote}${extensionNote}requirement_ids (one end-to-end trace each): ${JSON.stringify(assignment.requirement_ids || [])}\n${bundleInstruction(bundle)}`.trimEnd();
  return `Harness assignment for this tactical_contract_reviewer (it wins over the caller's prompt; an identical copy is saved at ${path} for Harness: do not read it, everything is here).\n${contractLines(assignment.output_contract)}\n${shardNote}${narrowNote}${assignedFirst(assignment)}${carriedNote}${extensionNote}${assignment.scope.mode === 'design' ? `${DESIGN_DUTY_TEXT}\n` : ''}read these draft documents: ${JSON.stringify(assignment.documents)}\n${indexNote(assignment.documents)}${assignment.locations?.length ? `${LOCATIONS_INSTRUCTION}\n${locationsText(assignment.locations)}\n` : ''}${callerText(assignment)}scope: ${JSON.stringify(assignment.scope)}\n${own}\n${incrementalNote}\n${designFollowup}\n${research}${facts}${assignment.checklist ? `${assignment.checklist}\n` : ''}`.trimEnd();
}

// The findings of the latest independent review of an execution, without the freshness checks: the runner uses them only to
// tell a reopened owner which later owners also have a gap. Empty when no reviewer result or no parsable findings exist.
export async function tacticalContractFindings({ root, executionId }) {
  if (!ID.test(executionId || '')) return [];
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const events = liveReviewerEvents(log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'tactical_contract_reviewer'));
  const last = events.findLast((e) => e.event === 'SubagentStop');
  const stops = last ? shardEntries(events, last.contract_snapshot).entries.map((entry) => entry.stop) : [];
  try {
    const findings = stops.flatMap((stop) => { try { const f = JSON.parse(stop.result).findings; return Array.isArray(f) ? f : []; } catch { return []; } });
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
    const forcing = Object.keys({ ...reviewed, ...current }).filter((key) => !sectioned.includes(key) && (reviewed[key] ?? null) !== (current[key] ?? null));
    let changed_requirement_ids = [];
    if (forcing.length) {
      // Only requirements.md changed and its recorded id diff is newer than the review: the changed ids are the scope.
      if (forcing.some((key) => key !== REQUIREMENTS(planSetId))) return null;
      const diff = await readStampedRequirementIdDiff({ root, planSetId });
      // The diff must span exactly the reviewed requirements.md and the current one; a record without hashes means a full review.
      if (!diff || !diff.previous_sha256 || diff.previous_sha256 !== reviewed[REQUIREMENTS(planSetId)] || diff.current_sha256 !== current[REQUIREMENTS(planSetId)]) return null;
      changed_requirement_ids = [...new Set([...diff.changed_ids, ...diff.added_ids, ...diff.removed_ids])].sort();
      if (!changed_requirement_ids.length) return null;
    }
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
    for (const id of changed_requirement_ids) if (/^BIZ-\d{2}$/.test(id)) affected.add(id);
    return { changed_sections, changed_requirement_ids, affected: all ? null : [...affected] };
  } catch { return null; }
}

const normalizedFinding = (finding) => `${findingCategory(finding)} ${String(finding?.owner_stage || '')} ${String(finding?.summary || finding?.dependency_gap || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
const sameFinding = (a, b) => normalizedFinding(a) === normalizedFinding(b);

export async function recordTacticalDesignReview({ root, planSetId, executionId, contractSnapshot, reviewId, verdict, findings = [], at, carriedIds = [], carriedAll = false }) {
  const current = await currentSections({ root, planSetId, executionId, mode: 'design' });
  const path = designRecordPath(root, planSetId, executionId);
  let previous = null;
  try { previous = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous?.execution_id === executionId && previous?.review_id === reviewId) return;
  if (previous?.execution_id !== executionId) previous = null;
  const prior = Array.isArray(previous?.findings) ? previous.findings : [];
  const recurrence = findings.map((finding) => ({ ...finding, recurrence: prior.some((item) => sameFinding(item, finding)) ? 'recurring' : 'new' }));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, execution_id: executionId, review_id: reviewId, contract_snapshot: contractSnapshot, reviewed_at: at, verdict, findings: recurrence.map(({ recurrence: _recurrence, ...finding }) => finding), recurrence, ...(carriedIds.length ? { carried_ids: carriedIds } : {}), ...(carriedAll ? { carried_all: true } : {}), ...current }));
}

const FINDING_LIMIT = 400;

// The upstream gaps of a reopened execution as previous findings, or null when the input has no `context.reopen`.
// The gap text is in the blocked stage's result (`dependency_gap_result` input ref), plus any `context.pending_gaps` for this skill.
async function reopenScopeIds({ root, executionId }) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const ids = (await findExecutionInput(root, executionId).catch(() => null))?.input?.context?.reopen_scope?.ids;
  return Array.isArray(ids) && ids.length ? ids : null;
}
// Rows changed outside the reopen scope, computed live against the execution's start baseline, each with the reason the
// worker declared in scope_extensions (written beside the execution input at result receipt) when there is one; [] when none.
async function scopeExtensions({ root, executionId }) {
  try {
    const { findExecutionInput, executionInputAbsolutePath } = await import('./execution-input.mjs');
    const { reopenScopeViolations, scopeExtensionsFile } = await import('./reopen-scope.mjs');
    const input = (await findExecutionInput(root, executionId))?.input;
    let declared = [];
    try { declared = JSON.parse(await readFile(join(dirname(await executionInputAbsolutePath(root, executionId)), scopeExtensionsFile), 'utf8')); } catch { /* none declared yet */ }
    const reasons = new Map((Array.isArray(declared) ? declared : []).map((e) => [e.id, e.reason]));
    const out = new Map();
    for (const v of reopenScopeViolations({ root, input, baselinePath: join(root, '.io/runtime/executions', executionId, 'document-baseline.json') })) {
      const key = v.id || `section ${v.section}`;
      if (!out.has(key)) out.set(key, { ...(v.id ? { id: v.id } : {}), where: `${v.path}:${v.line}`, reason: reasons.get(v.id) || 'no reason declared yet' });
    }
    for (const [id, reason] of reasons) if (!out.has(id)) out.set(id, { id, reason });
    return [...out.values()];
  } catch { return []; }
}
async function reopenGaps({ root, executionId }) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const found = await findExecutionInput(root, executionId).catch(() => null);
  // A relaunch of the reopened stage keeps the dependency_gap_result input ref but may lose context.reopen.
  const reopen = found?.input?.context?.reopen;
  const gapRef = (found?.input?.input_refs || []).some((ref) => ref?.kind === 'dependency_gap_result');
  if ((!reopen || typeof reopen !== 'object') && !gapRef) return null;
  const owner = typeof reopen?.owner_stage === 'string' ? reopen.owner_stage : found.input.skill;
  const texts = [];
  for (const ref of found.input.input_refs || []) {
    if (ref?.kind !== 'dependency_gap_result' || ref.base !== 'session' || typeof ref.path !== 'string') continue;
    const result = await readFile(sessionOutputPath(root, ref.path, { create: false }), 'utf8').then(JSON.parse).catch(() => null);
    const gap = result?.dependency_gap ?? result?.summary;
    texts.push(typeof gap === 'string' ? gap : gap ? JSON.stringify(gap) : '');
  }
  const pending = found.input.context.pending_gaps?.[found.input.skill];
  if (Array.isArray(pending)) texts.push(...pending.map((gap) => typeof gap === 'string' ? gap : JSON.stringify(gap)));
  return [...new Set(texts.map((text) => text.trim().slice(0, FINDING_LIMIT)).filter(Boolean))].map((gap) => ({ owner_stage: owner, gap }));
}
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
  // With the findings ledger, per-id shards run only when no earlier review holds (other criteria, a wide change, or none yet). Narrowing them to
  // the changed sections would let every reviewer answer "unchanged" without judging anything.
  const { ledger } = await executionReviewInfo(root, executionId);
  const impact = ledger ? null : await incrementalImpact({ root, planSetId, executionId, mode: 'design', previous });
  const recurring_findings = previous.recurrence
    .filter((finding) => finding?.recurrence === 'recurring')
    .map((finding) => ({ ...finding, gap: String(finding.summary || finding.dependency_gap || '').trim().slice(0, FINDING_LIMIT) }));
  return { scope: { mode: 'design', review_mode: impact ? 'incremental' : 'full', changed_sections: impact?.changed_sections || [], ...(impact?.changed_requirement_ids?.length ? { changed_requirement_ids: impact.changed_requirement_ids } : {}), previous_findings: previousFindings(previous.findings), recurring_findings, previous_review_at: previous.reviewed_at }, affected: impact?.affected ?? null };
}

export async function tacticalDesignReviewScope(args) {
  return (await designScope(args)).scope;
}

export async function recordTacticalReviewSections({ root, planSetId, executionId = null, snapshotExecutionId = executionId, contractSnapshot = null, verdict, findings = [], at, carriedIds = [], carriedAll = false }) {
  const sections = await currentSections({ root, planSetId, executionId, mode: 'interface' });
  const path = recordPath(root, planSetId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, execution_id: snapshotExecutionId, contract_snapshot: contractSnapshot, reviewed_at: at, verdict, findings: findings.map((finding) => ({ ...finding })), ...(carriedIds.length ? { carried_ids: carriedIds } : {}), ...(carriedAll ? { carried_all: true } : {}), ...sections }));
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
  return { scope: { mode: 'incremental', changed_sections: impact.changed_sections, ...(impact.changed_requirement_ids.length ? { changed_requirement_ids: impact.changed_requirement_ids } : {}), ...base }, affected: impact.affected };
}

export async function tacticalContractReviewScope(args) {
  return (await interfaceScope(args)).scope;
}
