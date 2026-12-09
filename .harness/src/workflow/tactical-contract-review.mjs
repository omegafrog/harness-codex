import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile, lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { readStageDocument, resolveStageDocument } from './stage-documents.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { canonicalStageId } from './worktree-stages.mjs';
import { publicationDone } from './runner-publication.mjs';
import { readContextDesign, clean, names } from './domain-model-gate.mjs';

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

// The absolute file each reviewed document is read from (the draft when the execution has one, else the canonical file), or null when the draft deletes it.
// A reviewer handed these paths reads the bytes the snapshot hashes.
// Mode `design` (a tactical-design execution) reads only the documents that stage owns; later documents exist on a reopen but are stale.
const DESIGN_OWNERS = ['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary'];
export function tacticalDesignReviewDocuments(planSetId) {
  return tacticalContractDocuments(planSetId).filter((path) => !/^docs\/implementation\//.test(path));
}

export async function tacticalContractReviewDocuments({ root, planSetId, executionId, mode = 'interface' }) {
  const documents = {};
  for (const path of mode === 'design' ? tacticalDesignReviewDocuments(planSetId) : tacticalContractDocuments(planSetId)) documents[path] = await resolveStageDocument(root, path, executionId);
  return documents;
}

export async function tacticalContractSnapshot({ root, planSetId, executionId = null, mode = 'interface' }) {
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
  if (ui?.result_ref) {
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
  for (const path of files) hashes[`source:${path}`] = await sourceHash(root, path);
  return digest(JSON.stringify(hashes));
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
  const review = await tacticalContractReview({ root, planSetId, executionId: id, draft: false });
  if (!review.ok) throw new Error(`DESIGN_NOT_FROZEN: ${review.message}`);
}

export async function tacticalContractReview({ root, planSetId, executionId, draft = true }) {
  const fail = (message, reason = 'INVALID', findings = []) => ({ ok: false, message, reason, findings });
  if (!ID.test(executionId || '')) return fail('The tactical contract review execution is missing.');
  const path = sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false });
  const log = await readFile(path, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  const events = log.split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.agent_type === 'tactical_contract_reviewer');
  const stopIndex = events.findLastIndex((e) => e.event === 'SubagentStop');
  const stop = events[stopIndex];
  if (!stop) return fail(`Run a fresh independent tactical_contract_reviewer before completing this stage. harness-contract-review.mjs is not the tactical review path.`, 'MISSING');
  const start = events.slice(0, stopIndex).findLast((e) => e.event === 'SubagentStart' && e.agent_id === stop.agent_id);
  if (!start || !start.agent_id || !start.session_id || start.session_id !== stop.session_id || start.forked || stop.forked || stop.provenance_verified !== true || !start.contract_snapshot || start.contract_snapshot !== stop.contract_snapshot) return fail('The independent reviewer was not fresh or the reviewed design/source changed during review; run it again.', 'UNVERIFIED');
  let review; try { review = JSON.parse(stop.result); } catch { return fail('The independent reviewer returned invalid JSON; run it again.'); }
  // Executions prepared before the coverage ledger keep the two-key shape.
  const { ledger, mode } = await executionReviewInfo(root, executionId);
  const owners = new Set(mode === 'design' ? DESIGN_OWNERS : ['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface']);
  if (!review || Object.keys(review).sort().join(',') !== (ledger ? 'checked,findings,verdict' : 'findings,verdict') || !['pass', 'revise'].includes(review.verdict) || !Array.isArray(review.findings) || (review.verdict === 'pass' ? review.findings.length !== 0 : !review.findings.length || review.findings.some((f) => !f || Object.keys(f).sort().join(',') !== 'dependency_gap,owner_stage' || !owners.has(canonicalStageId(f.owner_stage)) || typeof f.dependency_gap !== 'string' || !f.dependency_gap.trim()))) return fail('The independent reviewer returned an invalid verdict; run it again.');
  const snapshot = await tacticalContractSnapshot({ root, planSetId, executionId: draft ? executionId : null, mode });
  if (ledger) {
    const incomplete = ledgerProblem(review, start);
    if (incomplete) return fail(`The reviewer's coverage ledger is incomplete: ${incomplete} Run a fresh reviewer again.`, 'INCOMPLETE');
  }
  if (snapshot !== stop.contract_snapshot) return fail('The design or source changed after the independent review; run it again before approval.', 'STALE');
  // Advisory only: the base for the next review's scope. A failure to record never changes the verdict.
  // A design review never records the incremental scope: that record is the interface review's base.
  if (mode !== 'design') await recordTacticalReviewSections({ root, planSetId, executionId: draft ? executionId : null, verdict: review.verdict, findings: review.findings, at: stop.timestamp || new Date().toISOString() }).catch(() => {});
  if (review.verdict !== 'pass') return fail(`Independent review found unresolved implementation contracts: ${JSON.stringify(review.findings)}`, 'REVISE', review.findings);
  return { ok: true, reason: 'PASS' };
}

async function executionReviewInfo(root, executionId) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const found = await findExecutionInput(root, executionId).catch(() => null);
  return { ledger: found?.input.context?.tactical_contract_review_ledger === true, mode: found?.input.skill === 'tactical-design' ? 'design' : 'interface' };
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
  return null;
}

// What Harness hands the reviewer at start, independent of the caller's prompt: documents, scope, every id it must mark, and the output shape.
export async function tacticalReviewAssignment({ root, planSetId, executionId, mode = 'interface' }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode });
  const scope = mode === 'design' ? { mode: 'design', changed_sections: [], previous_findings: [], previous_review_at: null } : await tacticalContractReviewScope({ root, planSetId, executionId }).catch(() => ({ mode: 'full', changed_sections: [], previous_findings: [], previous_review_at: null }));
  const text = await readStageDocument(root, `docs/specs/${planSetId}/tactical-design.md`, executionId);
  const required = [], unchangeable = [];
  for (const context of (text === null ? null : readContextDesign(text)) || []) {
    const section = `tactical-design.md: BC ${context.id}`;
    const stable = scope.mode === 'incremental' && !scope.changed_sections.includes(section);
    const ids = [...context.application.map((row) => clean(row['AS'])), ...context.interfaces.flatMap((row) => names(row['인터페이스']))].filter(Boolean);
    for (const id of ids) { required.push(id); if (stable) unchangeable.push(id); }
  }
  const previous = scope.previous_findings.map((_, index) => `P${index + 1}`);
  const required_ids = [...new Set([...required, ...previous])];
  const output_contract = mode === 'design' ? TACTICAL_DESIGN_REVIEW_OUTPUT_CONTRACT : TACTICAL_REVIEW_OUTPUT_CONTRACT;
  return { documents, scope, required_ids, unchangeable_ids: [...new Set(unchangeable)], output_contract };
}

export const TACTICAL_REVIEW_OUTPUT_CONTRACT = 'Reply with exactly one JSON object as your final message, no prose, no code fence: {"verdict":"pass"|"revise","findings":[{"owner_stage":"<one of: requirements, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data>","dependency_gap":"<what is missing, in Korean>"}],"checked":[{"id":"<required id>","result":"ok"|"gap"|"unchanged"}]}. checked has exactly one entry per required id (every AS id, every interface name, and P1..Pn for each previous finding); mark an id only after its row was compared with the code and the other documents. "unchanged" is allowed only in an incremental review for ids of sections outside scope.changed_sections, never for P ids. Use verdict "pass" with empty findings only when no id is "gap"; use "revise" when at least one id is "gap". Do not add any other keys.';

export const TACTICAL_DESIGN_REVIEW_OUTPUT_CONTRACT = TACTICAL_REVIEW_OUTPUT_CONTRACT
  .replace('<one of: requirements, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data>', `<one of: ${DESIGN_OWNERS.join(', ')}>`)
  .replace(' "unchanged" is allowed only in an incremental review for ids of sections outside scope.changed_sections, never for P ids.', ' This is a design review: never use "unchanged".')
  .replace(', and P1..Pn for each previous finding', '');

export function tacticalReviewAssignmentText(assignment, path) {
  return `Harness assignment for this tactical_contract_reviewer (it wins over the caller's prompt; also saved at ${path}).\nread these draft documents: ${JSON.stringify(assignment.documents)}\nscope: ${JSON.stringify(assignment.scope)}\nrequired_ids (one checked entry each): ${JSON.stringify(assignment.required_ids)}\nunchanged is allowed only for: ${JSON.stringify(assignment.scope.mode === 'incremental' ? assignment.unchangeable_ids : [])}\n${assignment.output_contract}`;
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
    return Array.isArray(findings) ? findings.filter((f) => typeof f?.owner_stage === 'string' && typeof f.dependency_gap === 'string' && f.dependency_gap.trim()) : [];
  } catch { return []; }
}

// ---- Incremental review scope (advisory; the snapshot freshness check above is the only gate) ----

const SECTION_DOCUMENTS = (planSetId) => ({ tactical_design: `docs/specs/${planSetId}/tactical-design.md`, domain_model: `docs/specs/${planSetId}/domain-model.md`, api: `docs/implementation/${planSetId}/api.md`, data: `docs/implementation/${planSetId}/data.md`, ui: `docs/implementation/${planSetId}/ui.md`, ui_handoff: `docs/implementation/${planSetId}/ui-handoff.md` });
const TECHNOLOGY = (planSetId) => `docs/implementation/${planSetId}/technology.md`;
const REQUIREMENTS = (planSetId) => `docs/specs/${planSetId}/requirements.md`;
const recordPath = (root, planSetId) => sessionOutputPath(root, `runtime/tactical-contract-review/${planSetId}.json`);

// Digest per top-level `## ` section (a `## BC <name>` heading is one section); text before the first heading is `(preamble)`. Fenced lines are not headings.
export function sectionDigests(text) {
  const sections = new Map();
  let name = '(preamble)', lines = [], fence = false;
  const flush = () => { let key = name, n = 1; while (sections.has(key)) key = `${name} #${++n}`; sections.set(key, digest(lines.join('\n'))); };
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^## /.test(line)) { flush(); name = line.slice(3).trim(); lines = [line]; } else lines.push(line);
  }
  flush();
  if (sections.get('(preamble)') === digest('')) sections.delete('(preamble)');
  return Object.fromEntries(sections);
}

async function currentSections({ root, planSetId, executionId }) {
  const docs = {};
  for (const [key, path] of Object.entries(SECTION_DOCUMENTS(planSetId))) { const text = await readStageDocument(root, path, executionId); docs[key] = text === null ? {} : sectionDigests(text); }
  const technology = await readStageDocument(root, TECHNOLOGY(planSetId), executionId);
  const requirements = await readStageDocument(root, REQUIREMENTS(planSetId), executionId);
  return { requirements: requirements === null ? null : digest(requirements), technology: technology === null ? {} : sectionDigests(technology), documents: docs };
}

export async function recordTacticalReviewSections({ root, planSetId, executionId = null, verdict, findings = [], at }) {
  const sections = await currentSections({ root, planSetId, executionId });
  const path = recordPath(root, planSetId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ plan_set_id: planSetId, reviewed_at: at, verdict, findings: findings.map((f) => ({ owner_stage: canonicalStageId(f.owner_stage), dependency_gap: f.dependency_gap })), ...sections }));
}

const FINDING_LIMIT = 400;

// The scope handed to the reviewer in its assignment. Any doubt (no record, unreadable record, other plan set, changed requirements,
// changed technology, more than half of the sections changed) is `full`.
export async function tacticalContractReviewScope({ root, planSetId, executionId = null }) {
  const full = { mode: 'full', changed_sections: [], previous_findings: [], previous_review_at: null };
  let previous;
  try { previous = JSON.parse(await readFile(recordPath(root, planSetId), 'utf8')); } catch { return full; }
  const shape = previous && previous.plan_set_id === planSetId && typeof previous.reviewed_at === 'string' && Array.isArray(previous.findings) && previous.documents && typeof previous.documents === 'object' && previous.technology && typeof previous.technology === 'object' && 'requirements' in previous;
  if (!shape) return full;
  const current = await currentSections({ root, planSetId, executionId });
  const base = { previous_findings: previous.findings.filter((f) => typeof f?.owner_stage === 'string' && typeof f.dependency_gap === 'string').map((f) => ({ owner_stage: f.owner_stage, gap: f.dependency_gap.trim().slice(0, FINDING_LIMIT) })), previous_review_at: previous.reviewed_at };
  const changed = [];
  let total = 0;
  const compare = (label, before, after) => {
    if (!before || typeof before !== 'object') throw new Error('unreadable');
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) { total += 1; if (before[name] !== after[name]) changed.push(`${label}: ${name}`); }
  };
  try {
    if (previous.requirements !== current.requirements) return { ...full, ...base };
    const technologyChanged = changed.length;
    compare('technology.md', previous.technology, current.technology);
    if (changed.length > technologyChanged) return { ...full, ...base };
    for (const [key, path] of Object.entries(SECTION_DOCUMENTS(planSetId))) compare(path.split('/').at(-1), previous.documents[key], current.documents[key]);
  } catch { return full; }
  if (changed.length * 2 > total) return { ...full, ...base };
  return { mode: 'incremental', changed_sections: changed, ...base };
}
