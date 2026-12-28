import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, posix } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { assertActiveReviewAdmission, updateReviewAttempt, inspectActiveReviewAttempt, inspectReviewHistory } from './review-attempts.mjs';
import { normalizeReviewContent, reviewDelta } from './review-delta.mjs';
import { planSetStructureFindings, tacticalCopyFindings, copyTacticalRows, requirementOwnershipFindings, repairIndexTable, repairDependencies } from './plan-set-structure.mjs';
import { addMissingReferences } from './design-refs.mjs';
import { recordFormatNotes } from './format-notes.mjs';
import { applicationServiceErrors, readRequirementsJson, readTicketsJson, ticketsJsonPath, validate as validateTickets } from './tickets-json.mjs';
import { E2E_TICKET_ID, readE2EScenarios, validateE2EScenarios, e2eScenariosPath } from './e2e-scenarios.mjs';
import { sessionDirectory, sessionOutputPath, stageExecutionPaths } from './session-output.mjs';
import { resolveStageDocument, resolveStageSessionDocument, stageDocumentDrafts } from './stage-documents.mjs';
import { readSkillSessionJson } from './stage-runtime.mjs';
import { parseWorktreeRecord, resolveExecutionWorkspace } from './worktrees.mjs';
import { findExecutionInput } from './execution-input.mjs';
import { parseYaml } from '../eval/yaml.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_DOCUMENT } from './worktree-stages.mjs';
import { requiresTicketReviews, ticketReviewStatus, pendingTicketsMessage, planTicketShards, openTicketFindings, openTicketFindingsMessage } from './plan-ticket-review.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const EXECUTION_CONTEXT_REQUIRED = 'Plan review admission requires its runner workspace and execution identity';
const hash = (value) => createHash('sha256').update(value).digest('hex');
function requireValue(value, message) { if (!value) throw new Error(message); }

export async function assertPlanIssueDrafts({ root, plans, session = sessionDirectory(root), executionId }) {
  const config = await readFile(join(root, '.harness/harness.yaml'), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  if (parseYaml(config).tracker?.mode !== 'github') return;
  const missing = [];
  for (const name of ['parent', ...plans.map((plan) => plan.id)]) {
    const path = `runtime/to-ticket/drafts/${name}.md`;
    await assertWorkspaceTarget(session, path);
    const body = await readFile(executionId ? await resolveStageSessionDocument(root, path, executionId) : join(session, path), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
    if (!body.trim()) missing.push(path);
  }
  requireValue(!missing.length, `to-ticket must save a GitHub Issue draft for the plan set and every plan in the session directory before completing; missing or empty: ${missing.join(', ')}`);
}
// Mechanical defects of a tactical-flow plan set are rejected together before an attempt exists, so they cost no review round.
export async function e2eContractFindings({ root, planSetId, tickets }) {
  const findings = [], path = e2eScenariosPath(planSetId);
  const doc = await readE2EScenarios(root, planSetId);
  const requirements = await readRequirementsJson(root, planSetId).catch(() => null);
  if (!doc) findings.push(`${path} is missing; write the E2E scenarios from requirements.json`);
  else if (doc.__invalid) findings.push(`${path} is not valid JSON: ${doc.__invalid}`);
  else findings.push(...validateE2EScenarios(doc, { requirementIds: (requirements?.items ?? []).map((item) => item.id), planSetId }).errors);
  const list = tickets.tickets ?? [], e2e = list.find((ticket) => ticket.id === E2E_TICKET_ID);
  if (!e2e) findings.push(`tickets.json has no \`${E2E_TICKET_ID}\` ticket; add the final E2E ticket`);
  else for (const ticket of list) if (ticket.id !== E2E_TICKET_ID && !(e2e.depends_on ?? []).includes(ticket.id)) findings.push(`the \`${E2E_TICKET_ID}\` ticket must depend on every feature ticket; ${ticket.id} is missing`);
  return findings;
}
export async function planStructureFindings({ root, snapshot, executionId, notes = [] }) {
  const tactical = [TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT].map((name) => `docs/specs/${snapshot.plan_set_id}/${name}`);
  const designPath = tactical.find((path) => snapshot.design_paths.includes(path));
  if (!designPath) return [];
  const index = (await safeFile(root, `${snapshot.base}/plans.md`, executionId)).content.toString('utf8');
  const findings = planSetStructureFindings({ index, plans: snapshot.plans, notes });
  const design = (await safeFile(root, designPath, executionId)).content.toString('utf8');
  const referenced = await readTicketsJson(root, snapshot.plan_set_id);
  const applicationServices = Object.fromEntries((referenced?.tickets ?? []).map((ticket) => [ticket.id, ticket.application_services ?? []]));
  const data = await safeFile(root, `docs/implementation/${snapshot.plan_set_id}/data.md`, executionId).then((file) => file.content.toString('utf8'), (error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  for (const why of tacticalCopyFindings({ design, data, plans: snapshot.plans, applicationServices })) notes.push({ gate: 'plan_set_structure', code: 'TACTICAL_ROW_FORM', why });
  const requirements = await safeFile(root, `docs/specs/${snapshot.plan_set_id}/requirements.md`, executionId).then((file) => file.content.toString('utf8'), (error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  // ADR-016 D14: tickets.json, when present, must validate against requirements.json and name only written plan files.
  const tickets = await readTicketsJson(root, snapshot.plan_set_id);
  findings.push(...requirementOwnershipFindings({ requirements, plans: snapshot.plans, tickets }));
  if (tickets) {
    const requirements = await readRequirementsJson(root, snapshot.plan_set_id);
    const path = ticketsJsonPath(snapshot.plan_set_id);
    const structure = validateTickets(tickets, { path, requirements }).map((error) => `${error.code}: ${error.why} — ${error.fix}`);
    findings.push(...structure);
    // Ticket size is otherwise first checked when the stage finishes; refuse it before any reviewer starts.
    if (!structure.length) findings.push(...(await applicationServiceErrors({ root, planSetId: snapshot.plan_set_id, tickets, path })).map((error) => `${error.code}: ${error.why} — ${error.fix}`));
    const planIds = new Set(snapshot.plans.map((plan) => plan.id));
    for (const ticket of tickets.tickets ?? []) if (ticket?.id && !planIds.has(ticket.id)) findings.push(`tickets.json ticket ${ticket.id} has no ${snapshot.base}/${ticket.id}.md`);
  }
  if (tickets) findings.push(...(await e2eContractFindings({ root, planSetId: snapshot.plan_set_id, tickets })));
  return findings;
}

const MAX_INLINE_FINDINGS = 20;

// Rewrites ticket AS rows from the tactical design in the file the snapshot read; returns one line per copied row.
async function copyTacticalRowsInto({ root, snapshot, executionId }) {
  const designPath = [TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT].map((name) => `docs/specs/${snapshot.plan_set_id}/${name}`).find((path) => snapshot.design_paths.includes(path));
  if (!designPath) return [];
  const design = (await safeFile(root, designPath, executionId)).content.toString('utf8');
  const lines = [];
  for (const plan of snapshot.plans) {
    const fixed = copyTacticalRows({ design, body: plan.body });
    if (!fixed.copied.length) continue;
    const target = executionId && plan.path.startsWith('docs/plans/') ? await resolveStageDocument(root, plan.path, executionId) : join(root, plan.path);
    const session = sessionDirectory(root, { create: false });
    const inside = (base) => target && (target === base || target.startsWith(`${base}/`));
    if (!target || !(inside(root) || inside(session))) continue;
    await writeFile(target, fixed.body);
    for (const { id, columns } of fixed.copied) lines.push(`Harness copied ${plan.id}.md ${id} (${columns.join(', ')}) from tactical-design.md`);
  }
  return lines;
}

const findingTicket = (finding, ids) => ids.find((id) => finding.startsWith(`${id}.md `) || finding.startsWith(`ticket ${id}.md `)) ?? '_plan-set';

// More than MAX_INLINE_FINDINGS findings go to one file per ticket under the execution directory.
export async function structureFindingsMessage({ root, findings, ticketIds = [], executionId, copied = [] }) {
  const head = copied.length ? `${copied.join('\n')}\n` : '';
  if (findings.length <= MAX_INLINE_FINDINGS || !executionId) return `${head}Plan set structure check failed; no review round was used. Fix every finding, then begin again:\n- ${findings.join('\n- ')}`;
  const directory = join(stageExecutionPaths(root, executionId, { create: true }).directory, 'structure-findings');
  await mkdir(directory, { recursive: true });
  const groups = new Map();
  for (const finding of findings) {
    const name = findingTicket(finding, ticketIds);
    groups.set(name, [...(groups.get(name) ?? []), finding]);
  }
  const rows = [];
  for (const [name, list] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const file = join(directory, `${name}.md`);
    await writeFile(file, `# Structure findings: ${name}\n\n- ${list.join('\n- ')}\n`);
    rows.push(`- ${name}: ${list.length} findings, ${file}`);
  }
  return `${head}Plan set structure check failed with ${findings.length} findings; no review round was used. Findings are in these files:\n${rows.join('\n')}\nFix every finding in these files, then begin again.`;
}

// Writes one file of the plan set the way the snapshot read it (the stage's own copy of docs/plans documents).
async function writePlanSetFile({ root, path, content, executionId }) {
  const target = executionId && path.startsWith('docs/plans/') ? await resolveStageDocument(root, path, executionId) : join(root, path);
  const session = sessionDirectory(root, { create: false });
  const inside = (base) => target && (target === base || target.startsWith(`${base}/`));
  if (!target || !(inside(root) || inside(session))) return false;
  await writeFile(target, content);
  return true;
}

// Batch 1: Harness fixes the index table layout, the dependency declarations and the missing design references itself.
async function repairPlanSet({ root, snapshot, executionId }) {
  const lines = [];
  const indexPath = `${snapshot.base}/plans.md`;
  let index = (await safeFile(root, indexPath, executionId)).content.toString('utf8');
  const original = index;
  const table = repairIndexTable(index);
  index = table.index;
  if (table.removed) lines.push(`Harness removed ${table.removed} blank line(s) inside the plans.md index table`);
  const tickets = await readTicketsJson(root, snapshot.plan_set_id);
  const list = tickets?.tickets ?? [];
  const dependsOn = new Map(list.filter((ticket) => ticket?.id && Array.isArray(ticket.depends_on)).map((ticket) => [ticket.id, ticket.depends_on]));
  const deps = repairDependencies({ index, plans: snapshot.plans, dependsOn });
  index = deps.index;
  lines.push(...deps.repaired);
  const changed = new Map(deps.bodies.map(({ id, body }) => [id, body]));
  const services = new Map(list.filter((ticket) => ticket?.id).map((ticket) => [ticket.id, ticket.application_services ?? []]));
  for (const plan of snapshot.plans) {
    const withRefs = addMissingReferences(changed.get(plan.id) ?? plan.body, services.get(plan.id) ?? []);
    if (withRefs !== null) { changed.set(plan.id, withRefs); lines.push(`Harness added the missing AS references to ${plan.id}.md 설계 참조`); }
  }
  let wrote = false;
  if (index !== original) wrote = await writePlanSetFile({ root, path: indexPath, content: index, executionId }) || wrote;
  for (const plan of snapshot.plans) if (changed.has(plan.id)) wrote = await writePlanSetFile({ root, path: plan.path, content: changed.get(plan.id), executionId }) || wrote;
  return wrote ? lines : [];
}

async function assertPlanSetStructure({ root, snapshot, executionId }) {
  const copied = [...(await copyTacticalRowsInto({ root, snapshot, executionId })), ...(await repairPlanSet({ root, snapshot, executionId }))];
  if (copied.length) {
    const fresh = await snapshotPlanSet({ root, planSetId: snapshot.plan_set_id, executionId });
    Object.assign(snapshot, fresh);
    process.stderr.write(`${copied.join('\n')}\n`);
  }
  const notes = [];
  const findings = await planStructureFindings({ root, snapshot, executionId, notes });
  recordFormatNotes(root, executionId, notes);
  if (findings.length) throw new Error(await structureFindingsMessage({ root, findings, ticketIds: snapshot.plans.map((plan) => plan.id), executionId, copied }));
}

export function validateCanonicalPlanReference(reference) {
  requireValue(reference?.kind === 'file', 'Canonical plan must be a workspace file');
  requireValue(typeof reference.reference === 'string' && reference.reference, 'Canonical plan reference is required');
  requireValue(reference.hash_algorithm === 'sha256' && reference.normalization === 'frontmatter-status-excluded-v1' && /^[a-f0-9]{64}$/.test(reference.sha256 || ''), 'Canonical plan hash metadata is invalid');
  requireValue(typeof reference.input_key === 'string' && reference.input_key.endsWith('#canonical'), 'Canonical plan input key is invalid');
  requireValue(!isAbsolute(reference.reference) && !reference.reference.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') && !reference.reference.includes('#'), 'Canonical plan file must be workspace-relative');
}

async function safeFile(root, path, executionId) {
  requireValue(typeof path === 'string' && path && !path.startsWith('/') && !path.split(/[\\/]/).some((part) => !part || part === '.' || part === '..'), `Invalid workspace-relative path: ${path}`);
  await assertWorkspaceTarget(root, path);
  const target = executionId && path.startsWith('docs/plans/') ? await resolveStageDocument(root, path, executionId) : join(root, path);
  if (target === null) throw Object.assign(new Error(`The stage removed ${path}`), { code: 'ENOENT' });
  const info = await lstat(target);
  requireValue(info.isFile() && !info.isSymbolicLink(), `Expected a regular non-symlink file: ${path}`);
  const content = await readFile(target);
  return { content, sha256: hash(content) };
}

// A plan set is reviewed against the documents the tactical flow settled: the fixed requirements, the tactical design
// (`tactical-design.md`, or the legacy name an earlier Harness gave it), the project glossary and context map, and the
// technology, UI handoff, API and data decisions. Whichever of them exist are the review basis; nothing here needs a
// Product or Architecture Spec.
const DECISION_DOCUMENTS = ['technology', 'ui', 'ui-handoff', 'api', 'data'];
export const planDesignCandidates = (planSetId) => [
  `docs/specs/${planSetId}/requirements.md`,
  `docs/specs/${planSetId}/${TACTICAL_DESIGN_DOCUMENT}`,
  `docs/specs/${planSetId}/${LEGACY_TACTICAL_DESIGN_DOCUMENT}`,
  'CONTEXT.md',
  'CONTEXT-MAP.md',
  ...DECISION_DOCUMENTS.map((name) => `docs/implementation/${planSetId}/${name}.md`),
];
// Specs of a plan set that predates the tactical flow stay in its review basis when they exist, so that plan set keeps a
// current review. They are never required and the current flow never writes them.
const legacySpecPaths = (planSetId) => [`docs/specs/${planSetId}/product-spec.md`, `docs/specs/${planSetId}/architecture-spec.md`];
const exists = (root, path) => safeFile(root, path).then(() => true, (error) => (error.code === 'ENOENT' ? false : Promise.reject(error)));

export async function planDesignPaths({ root, planSetId }) {
  requireValue(ID.test(planSetId || ''), 'Valid plan-set ID is required');
  const paths = [];
  for (const path of planDesignCandidates(planSetId)) if (await exists(root, path)) paths.push(path);
  return paths;
}

async function discoverPlans({ root, base, executionId }) {
  const entries = await readdir(join(root, base), { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT' && executionId) return [];
    throw error;
  });
  const paths = new Set(entries.filter((entry) => entry.isFile()).map((entry) => `${base}/${entry.name}`));
  if (executionId) {
    for (const { path } of await stageDocumentDrafts(root, executionId)) {
      if (posix.dirname(path) !== base) continue;
      if (await resolveStageDocument(root, path, executionId) === null) paths.delete(path);
      else paths.add(path);
    }
  }
  const plans = [];
  for (const path of paths) {
    const name = posix.basename(path);
    if (!name.endsWith('.md') || name === 'plans.md') continue;
    const id = name.slice(0, -3);
    requireValue(ID.test(id), `Invalid canonical plan filename: ${name}`);
    const file = await safeFile(root, path, executionId);
    plans.push({ id, path, body: file.content.toString('utf8'), sha256: hash(normalizeReviewContent(path, file.content)) });
  }
  if (plans.length) return plans.sort((a, b) => a.id.localeCompare(b.id));

  throw new Error(`No canonical plan documents found under ${base}`);
}

export async function snapshotPlanSet({ root, planSetId, executionId } = {}) {
  requireValue(ID.test(planSetId || ''), 'Valid plan-set ID is required');
  let executionWorkspace = null;
  let worktreeText;
  try { worktreeText = await readFile(join(sessionDirectory(root, { create: false }), 'worktree.json'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (worktreeText !== undefined) {
    const record = parseWorktreeRecord(worktreeText);
    requireValue(record.plan_set_id === planSetId, `plan_set_id mismatch: worktree.json has ${record.plan_set_id || '(unset)'}, requested ${planSetId}`);
    executionWorkspace = await resolveExecutionWorkspace(root, planSetId);
  }
  const base = `docs/plans/${planSetId}`;
  const indexFile = await safeFile(root, `${base}/plans.md`, executionId);
  const designPaths = await planDesignPaths({ root, planSetId });
  const session = sessionDirectory(root, { create: false });
  const statePath = join(session, 'runtime/orchestrator/state.json');
  const hasState = await lstat(statePath).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
  const state = hasState ? await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/state.json' }) : null;
  const ui = state?.stages?.['interface'];
  if (ui?.status === 'completed' && ui.code === 'OK' && ui.result_ref) {
    const brief = state.stages['frontend-design-brief'];
    const refreshed = brief?.status === 'completed' && brief.code === 'OK' && brief.result_ref
      ? await readSkillSessionJson({ root, session_directory: session, path: brief.result_ref }).catch(() => null) : null;
    const result = refreshed ?? await readSkillSessionJson({ root, session_directory: session, path: ui.result_ref });
    for (const artifact of result.artifacts.filter((item) => item.base === 'session' && item.kind === 'frontend_design_brief')) {
      const path = `.io/${artifact.path}`;
      const file = await safeFile(root, path);
      requireValue(file.sha256 === artifact.sha256, 'Frontend design brief changed after its design stage completed');
      designPaths.push(path);
    }
  }
  const specPaths = (await Promise.all(legacySpecPaths(planSetId).map((path) => exists(root, path)))).every(Boolean) ? legacySpecPaths(planSetId) : [];
  const plans = await discoverPlans({ root, base, executionId });
  requireValue(plans.length > 0, 'Plan set has no split plans');
  requireValue(designPaths.length + specPaths.length > 0, `Plan set has no design basis: expected the tactical flow's documents (docs/specs/${planSetId}/tactical-design.md, docs/implementation/${planSetId}/*.md)`);

  const inputs = { [`${base}/plans.md`]: indexFile.sha256 };
  for (const path of [...designPaths, ...specPaths]) {
    const file = await safeFile(root, path);
    inputs[path] = file.sha256;
  }
  for (const plan of plans) {
    const key = plan.path || `${base}/plans/${plan.id}#canonical`;
    inputs[key] = plan.sha256;
  }
  return { plan_set_id: planSetId, base, design_paths: designPaths, spec_paths: specPaths, plans, inputs, execution_workspace: executionWorkspace };
}

export async function validatePlanReviewAdmission({ root, planSetId, admission, requireActive = true }) {
  requireValue(ID.test(planSetId || '') && admission?.status === 'pass' && typeof admission.attempt_id === 'string', 'Invalid plan review admission target');
  const scope = `plan-${planSetId}`;
  const inputs = admission.inputs;
  const { executionId } = await assertActiveReviewAdmission({ root, scope, attemptId: admission.attempt_id, inputs, requireActive });
  const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
  requireValue(sameInputs(snapshot.inputs, inputs), 'Plan review admission snapshot is stale');
  if (admission.review_delta) {
    const { reviewAdmissionPreviousInputs } = await import('./review-attempts.mjs');
    const previousInputs = await reviewAdmissionPreviousInputs({ root, scope, attemptId: admission.attempt_id });
    requireValue(JSON.stringify(admission.previous_inputs) === JSON.stringify(previousInputs), 'Plan review delta baseline does not match history');
    requireValue(JSON.stringify(admission.review_delta) === JSON.stringify(await planReviewDelta({ root, inputs, previousInputs, executionId })), 'Plan review delta does not match admitted inputs');
  }
  return admission;
}


export async function inspectPlanSet({ root, planSetId, phase, planId, executionId } = {}) {
  try {
    requireValue(['planning', 'dispatch', 'completion'].includes(phase), 'Valid plan-set phase is required');
    const snapshot = await snapshotPlanSet({ root, planSetId, executionId: phase === 'planning' ? executionId : undefined });
    if (phase === 'planning') await assertPlanIssueDrafts({ root, plans: snapshot.plans, executionId });
    const history = await inspectReviewHistory({ root, scope: `plan-${planSetId}` });
    const review = history.last_review;
    requireValue(history.recorded_state === 'pass' && review?.verdict === 'pass', 'Fresh independent plan review is missing or not passing');
    requireValue(sameInputs(snapshot.inputs, review.inputs), 'Plan review is stale; review changed sections and affected relationships with a fresh reviewer');
    if (phase === 'dispatch' || (phase === 'completion' && planId)) requireValue(snapshot.plans.some((plan) => plan.id === planId), `Plan ${planId || '(missing)'} is not in the reviewed plan set`);
    const selected = planId ? snapshot.plans.find((plan) => plan.id === planId) : null;
    const canonicalBody = selected?.body || '';
    const canonicalKey = selected?.path || `${snapshot.base}/plans/${selected?.id}#canonical`;
    return { status: 'pass', reason: `plan_set_${phase}_current`, violations: [], details: {
      review_snapshot_sha256: hash(JSON.stringify(Object.keys(snapshot.inputs).sort().map((key) => [key, snapshot.inputs[key]]))),
      review_attempt_id: review.attempt_id,
      execution_workspace: snapshot.execution_workspace,
      plan_set_id: planSetId, ticket_id: snapshot.spec_paths[0]?.split("/")[2] ?? planSetId, design_paths: snapshot.design_paths, spec_paths: snapshot.spec_paths, plan_ids: snapshot.plans.map((plan) => plan.id),
      plan_id: planId || null, plan_reference: selected?.path || selected?.reference || null,
      product_spec_path: snapshot.spec_paths[0] ?? null, architecture_spec_path: snapshot.spec_paths[1] ?? null,
      canonical_plan: selected ? { kind: 'file', reference: selected.path, input_key: `${canonicalKey}#canonical`, hash_algorithm: 'sha256', normalization: 'frontmatter-status-excluded-v1', sha256: hash(normalizeReviewContent(selected.path, Buffer.from(canonicalBody))) } : null,
    } };
  } catch (error) { return { status: 'blocked', reason: error.message, violations: ['plan_review'] }; }
}


export async function inspectPlanSetImpact({ root, planSetId, executionId } = {}) {
  try {
    const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
    const history = await inspectReviewHistory({ root, scope: `plan-${planSetId}` });
    const prior = history.last_review?.inputs || {};
    const changed_paths = [...new Set([...Object.keys(prior), ...Object.keys(snapshot.inputs)])].filter((path) => prior[path] !== snapshot.inputs[path]).sort();
    const changedPlans = snapshot.plans.filter((plan) => changed_paths.includes(plan.path)).map((plan) => plan.id);
    const specificationChanged = changed_paths.some((path) => path.startsWith('docs/specs/') || path.startsWith('docs/implementation/') || path === 'CONTEXT.md' || path === 'CONTEXT-MAP.md' || path.startsWith('docs/contracts/'));
    const affected_plan_ids = specificationChanged ? snapshot.plans.map((plan) => plan.id) : changedPlans;
    return { status: 'pass', plan_set_id: planSetId, changed_paths, affected_plan_ids, revalidation: changed_paths.length ? 'Review changed sections and directly affected relationships with a fresh independent reviewer.' : 'No changed review inputs.' };
  } catch (error) { return { status: 'blocked', reason: error.message, plan_set_id: planSetId }; }
}

function sameInputs(current, reviewed) {
  return reviewed && Object.keys(current).length === Object.keys(reviewed).length && Object.entries(current).every(([path, digest]) => reviewed[path] === digest);
}

function planReviewDelta({ root, inputs, previousInputs, executionId }) {
  return reviewDelta({ root, inputs, previousInputs, readContent: async (path) => (await safeFile(root, path, executionId)).content });
}

// The exact contents a reviewer reads, checked against the snapshot hashes.
async function captureReviewerFiles(root, snapshot, executionId) {
  const files = [];
  for (const path of Object.keys(snapshot.inputs)) {
    const file = await safeFile(root, path, executionId);
    const plan = snapshot.plans.find((item) => item.path === path);
    const capturedHash = plan ? hash(normalizeReviewContent(path, file.content)) : hash(file.content);
    requireValue(capturedHash === snapshot.inputs[path], `Plan review input changed while preparing its admission: ${path}`);
    files.push({ path, sha256: capturedHash, normalization: plan ? 'frontmatter-status-excluded-v1' : 'raw-v1', ...(path === `${snapshot.base}/plans.md` ? { content: file.content.toString('utf8') } : {}) });
  }
  return files;
}

// Called by the SubagentStart hook of a plan reviewer, before the reviewer is bound: the admission is re-captured from the
// current files, so the review covers the plan set as it is when the reviewer starts, not as it was at `begin`. From the
// launch on, the write guard denies edits to the admitted files until the attempt is recorded or aborted.
export async function captureReviewSnapshotAtLaunch({ root, planSetId }) {
  const scope = `plan-${planSetId}`;
  const active = await inspectActiveReviewAttempt({ root, scope });
  if (!active.admission_ref || active.native_review?.agent_id) return { refreshed: false, attempt_id: active.attempt_id };
  const executionId = active.admission_execution_id;
  const snapshot = await snapshotPlanSet({ root, planSetId, executionId });
  if (sameInputs(snapshot.inputs, active.inputs)) return { refreshed: false, attempt_id: active.attempt_id };
  const files = await captureReviewerFiles(root, snapshot, executionId);
  const path = sessionOutputPath(root, active.admission_ref, { create: false });
  const original = await readFile(path, 'utf8');
  const admission = JSON.parse(original);
  requireValue(admission.attempt_id === active.attempt_id && admission.plan_set_id === planSetId && admission.execution_id === active.admission_execution_id, 'Plan review admission does not match its active attempt');
  await planReviewDelta({ root, inputs: snapshot.inputs, executionId });
  if (requiresTicketReviews(snapshot)) {
    const status = await ticketReviewStatus({ root, snapshot });
    const lost = (admission.ticket_reviews ?? []).map((item) => item.ticket).filter((id) => status.pending.includes(id));
    requireValue(!lost.length, `Ticket review no longer valid for the inputs at launch: ${lost.join(', ')}`);
    admission.ticket_reviews = status.reviewed;
  }
  const replace = async (text) => { const temporary = `${path}.${randomUUID()}.tmp`; await writeFile(temporary, text, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); };
  await replace(`${JSON.stringify({ ...admission, inputs: snapshot.inputs, files, captured_at_launch: true }, null, 2)}\n`);
  try { await updateReviewAttempt({ root, scope, action: 'refresh-inputs', attemptId: active.attempt_id, inputs: snapshot.inputs }); }
  catch (error) { await replace(original); throw error; }
  return { refreshed: true, attempt_id: active.attempt_id, changed_paths: Object.keys({ ...active.inputs, ...snapshot.inputs }).filter((key) => active.inputs[key] !== snapshot.inputs[key]).sort() };
}

// A reopened to-ticket stage may change only its reopen scope; the submission gate refuses the rest, so refuse it before a review round is spent.
async function assertReopenScope({ root, executionId }) {
  if (!EXECUTION_ID.test(executionId || '')) return;
  let input;
  try { ({ input } = await findExecutionInput(root, executionId)); } catch { return; }
  if (!input?.context?.reopen_scope?.ids?.length) return;
  const { reopenScopeViolations } = await import('./reopen-scope.mjs');
  const outside = reopenScopeViolations({ root, input, baselinePath: join(stageExecutionPaths(root, executionId).directory, 'document-baseline.json') });
  recordFormatNotes(root, executionId, outside.slice(0, 40).map((v) => ({ gate: 'reopen_scope_check', code: 'REOPEN_SCOPE_EXCEEDED', why: `${v.path}:${v.line} ${v.id ? `row ${v.id}` : `section ${v.section}`} changed outside the reopen scope`, path: v.path, line: v.line })));
}

export async function planReviewExecutionId(root) {
  const executionId = process.env.HARNESS_STAGE_EXECUTION_ID;
  if (executionId) {
    requireValue(process.env.HARNESS_WORKSPACE_ROOT === root && EXECUTION_ID.test(executionId), EXECUTION_CONTEXT_REQUIRED);
    return executionId;
  }
  if (process.cwd() !== root) return null;
  const { currentStageExecutionId } = await import('./native-context.mjs');
  return currentStageExecutionId(root);
}

export async function updatePlanReview({ root, planSetId, action, attemptId, review, reason, requireNative = false, direct = false }) {
  requireValue(ID.test(planSetId || ''), 'Valid plan-set ID is required');
  const scope = `plan-${planSetId}`;
  let snapshot;
  let executionId;
  let reviewerFiles;
  let ticketStatus;
  if (action === 'begin') {
    // When the stage cannot start the reviewer, its caller (the main session) opens the admission for the current stage
    // execution: the stage returned REVIEW_REQUIRED and is waiting for this review.
    executionId = await planReviewExecutionId(root);
    snapshot = await snapshotPlanSet({ root, planSetId, executionId });
    await assertPlanIssueDrafts({ root, plans: snapshot.plans, executionId });
    await assertPlanSetStructure({ root, snapshot, executionId });
    await assertReopenScope({ root, executionId });
    requireValue(EXECUTION_ID.test(executionId || ''), EXECUTION_CONTEXT_REQUIRED);
    if (requiresTicketReviews(snapshot)) {
      ticketStatus = await ticketReviewStatus({ root, snapshot });
      if (ticketStatus.pending.length) throw new Error(pendingTicketsMessage(ticketStatus, planTicketShards(snapshot, ticketStatus.pending).length));
      const open = openTicketFindings(ticketStatus);
      if (open.length) throw new Error(openTicketFindingsMessage(open, { root, planSetId, snapshot }));
    }
    reviewerFiles = await captureReviewerFiles(root, snapshot, executionId);
  }
  if (action === 'record') {
    const active = await inspectActiveReviewAttempt({ root, scope });
    if (process.env.HARNESS_STAGE_EXECUTION_ID) {
      await planReviewExecutionId(root);
      const native = active.native_review;
      if (!direct) {
        requireValue(!active.interrupted, `This plan review was marked interrupted (${active.interrupted?.detail || active.interrupted?.reason}); its result cannot be accepted. Abort it with a reason, or begin a fresh review, which settles it`);
        requireValue(active.attempt_id === attemptId && native?.execution_id === active.admission_execution_id && native.agent_id && native.stopped, 'Plan review record requires a stopped native reviewer bound to this admission by the subagent hook');
      }
    }
    requireValue(active.admission_ref && active.attempt_id === attemptId, 'Plan review attempt has no runner-owned admission file');
    snapshot = await snapshotPlanSet({ root, planSetId, executionId: active.admission_execution_id });
    const admitted = JSON.parse(await readFile(sessionOutputPath(root, active.admission_ref, { create: false }), 'utf8'));
    requireValue(admitted.attempt_id === attemptId && admitted.plan_set_id === planSetId && admitted.execution_id === active.admission_execution_id && JSON.stringify(admitted.inputs) === JSON.stringify(active.inputs), 'Recorded plan review does not match its runner-owned admission');
    requireValue(Array.isArray(admitted.files) && admitted.files.length === Object.keys(active.inputs).length && new Set(admitted.files.map((file) => file.path)).size === admitted.files.length && admitted.files.every((file) => {
      if (active.inputs[file.path] !== file.sha256 || (file.content === undefined ? false : typeof file.content !== 'string') || !['raw-v1', 'frontmatter-status-excluded-v1'].includes(file.normalization)) return false;
      if (file.content === undefined) return true;
      const content = Buffer.from(file.content);
      return hash(file.normalization === 'frontmatter-status-excluded-v1' ? normalizeReviewContent(file.path, content) : content) === file.sha256;
    }), 'Plan review admission contents do not match its snapshot');
  }
  if (direct && action === 'record') {
    const active = await inspectActiveReviewAttempt({ root, scope });
    review = { ...review, author_ids: [active.admission_execution_id], fork_turns: 'none' };
  }
  const result = await updateReviewAttempt({ root, scope, action, inputs: snapshot?.inputs, attemptId, review, reason, requireNative, direct });
  if (action !== 'begin') return result;
  const ref = `runtime/executions/${executionId}/plan-review-admission-${result.attempt_id}.json`;
  try {
    const review_delta = await planReviewDelta({ root, inputs: result.inputs, previousInputs: result.previous_inputs, executionId });
    const { directory } = stageExecutionPaths(root, executionId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, `plan-review-admission-${result.attempt_id}.json`), `${JSON.stringify({ schema_version: 1, execution_id: executionId, attempt_id: result.attempt_id, plan_set_id: planSetId, inputs: snapshot.inputs, files: reviewerFiles, ...(ticketStatus ? { ticket_reviews: ticketStatus.reviewed } : {}), previous_inputs: result.previous_inputs, previous_findings: result.previous_findings }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await updateReviewAttempt({ root, scope, action: 'bind-admission', attemptId: result.attempt_id, executionId, admissionRef: ref });
    return { ...result, review_delta, reviewer_input_ref: ref };
  } catch (error) {
    await updateReviewAttempt({ root, scope, action: 'abort', attemptId: result.attempt_id, reason: `pre-dispatch preparation: could not persist reviewer admission: ${error.message}` });
    throw error;
  }
}
