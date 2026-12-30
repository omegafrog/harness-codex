import { MERGED_STAGE_PARTS, mergedStageId, stageCovers } from './worktree-stages.mjs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadProvider } from './providers/index.mjs';
import { listDeclaredSkills } from './skill-declaration.mjs';
import { REVISION_OWNER_STAGE, allowedRevisionCodes } from './revision-codes.mjs';
import { QUICK_FIX_STAGE, FULL_WORKFLOW_REQUIRED } from './quick-fix.mjs';

// 구현 stage만 Spec 밖 동작을 구조화해 신고한다. 과거 결과 호환을 위해 저장 스키마에서는 선택으로 둔다.
const IMPLEMENTATION_FLOWS = new Set(['implement', 'implement-wrapper']);
const COMMIT_REQUEST_FLOWS = new Set([...IMPLEMENTATION_FLOWS, 'tactical-code', QUICK_FIX_STAGE]);
const STATUS_CODE_DESCRIPTION = 'Keep status and code paired: completed=OK; action_required=REVIEW_REQUIRED|SPEC_REVISION_REQUIRED|PLAN_REVISION_REQUIRED|IMPLEMENTATION_REVISION_REQUIRED|USER_DECISION_REQUIRED; blocked=ENVIRONMENT_UNAVAILABLE|PERMISSION_REQUIRED|DEPENDENCY_INCOMPLETE|FULL_WORKFLOW_REQUIRED (quick fix only)|INPUT_MISSING|MODEL_BINDING_UNAVAILABLE; failed=EXECUTION_ERROR|INVALID_INPUT|ARTIFACT_WRITE_FAILED. Envelope and result status/code must match.';

// Only the runner cancels an execution (when the user asks); a worker never submits cancelled.
export const WORKER_CANCEL_FEEDBACK = 'cancelled is not a worker result: only the runner cancels an execution when the user asks. Do the assigned work, or return blocked with the code your guide specifies (e.g. INPUT_MISSING / DEPENDENCY_INCOMPLETE with owner_stage) if you truly cannot.';
export function workerCancelErrors(value) {
  const cancelled = (item) => item && typeof item === 'object' && (item.status === 'cancelled' || item.code === 'CANCELLED');
  if (!cancelled(value) && !cancelled(value?.result)) return null;
  return [{ path: cancelled(value) ? '$.status' : '$.result.status', rule: 'worker_cancelled', expected: WORKER_CANCEL_FEEDBACK, value: 'cancelled' }];
}

// A requirements worker that read everything and returns failed without one activity in its draft gave up on the size of the work. It has
// the whole context, so it goes on; a new run would read it all again. The same holds for one that wrote the document and stops at a finding. Refused twice at most: a broken tool must stay reportable.
const UNSTARTED_LIMIT = 2;
export function unstartedErrors(value, { stageId, directory, draftRoot }) {
  const failed = [value, value?.result].some((item) => item && typeof item === 'object' && item.status === 'failed');
  if (!failed || stageId !== 'requirements' || !draftRoot) return null;
  const specs = join(draftRoot, 'docs/specs');
  const drafts = existsSync(specs) ? readdirSync(specs).map((name) => join(specs, name, 'requirements.md')).filter((file) => existsSync(file)) : [];
  if (!drafts.length) return null;
  const written = drafts.some((file) => /^###[ \t]+BIZ-\d+/m.test(readFileSync(file, 'utf8')));
  const counter = join(directory, 'unstarted-returns'), count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) || 0 : 0;
  if (count >= UNSTARTED_LIMIT) return null;
  writeFileSync(counter, String(count + 1));
  if (written) return [{ path: '$.result.status', rule: 'finding_is_no_failure', expected: 'The document is written, and a finding of a check or of the reviewer is work, no failure. Correct each finding. One that two decisions of the user cannot both hold is one question: return action_required / USER_DECISION_REQUIRED with it. A rule that stood before this run is no addition. Then run `verify --final` and submit. Return failed only when a tool or file is broken, and name it.', value: 'failed' }];
  return [{ path: '$.result.status', rule: 'nothing_written', expected: `The draft holds no activity yet, and the size of the work is no failure. You have read the inputs: write the first \`### BIZ-nn\` section into ${drafts[0]} now, check it with the \`form\` command, then write one activity per edit until all are there. Return failed only when a tool or file is broken, and name it.`, value: 'failed' }];
}

// INPUT_MISSING is evidence only when it names a file that does not exist. A worker whose tool cut a long file short has
// the input; it is sent back to read the rest instead of stopping the stage.
export const INPUT_MISSING_FEEDBACK = 'INPUT_MISSING must name the path of a file that does not exist, and every file your assignment names exists. A `truncated output` warning only means that one command was cut: read the rest of the file by line ranges (`sed -n <from>,<to>p <file>`) and continue the stage.';
export function inputMissingErrors(value, root) {
  const claims = [value, value?.result].some((item) => item && typeof item === 'object' && item.code === 'INPUT_MISSING');
  if (!claims || !root) return null;
  const text = [value?.result?.summary, value?.result?.dependency_gap, value?.summary].filter((item) => typeof item === 'string').join(' ');
  const paths = [...text.matchAll(/[A-Za-z0-9_.~-]*\/[A-Za-z0-9_./~-]+/g)].map((match) => match[0].replace(/[.,;:)]+$/, ''));
  const missing = paths.some((path) => !existsSync(isAbsolute(path) ? path : join(root, path)));
  return missing ? null : [{ path: '$.code', rule: 'input_missing_unverified', expected: INPUT_MISSING_FEEDBACK, value: 'INPUT_MISSING' }];
}

// A merged stage does the work of its parts itself, so it cannot wait for one of them.
// `tactical-ui` from interface means the screen design, which the frontend design stage owns now.
export function ownSectionErrors(stage, value) {
  const owner = value?.result?.owner_stage ?? value?.owner_stage;
  if (![value?.code, value?.result?.code].includes('DEPENDENCY_INCOMPLETE') || !owner || owner === 'tactical-ui' || !MERGED_STAGE_PARTS[stage] || mergedStageId(owner) !== stage) return null;
  return [{ path: '$.result.owner_stage', rule: 'own_section_dependency', expected: `${owner} is the work of this stage (${stage}), not of an earlier one: no other execution will do it. Repair it now, run its section check and submit again.`, value: owner }];
}

export const MODEL_BINDING_FEEDBACK = 'No spawn_agent call failed in your conversation, so the model binding is not shown to be unavailable. Start the helpers with the exact agent_type/model/reasoning_effort values your assignment lists; return MODEL_BINDING_UNAVAILABLE only after a spawn_agent call fails, quoting its error in summary.';
export const claimsModelBindingUnavailable = (value) => [value, value?.result].some((item) => item && typeof item === 'object' && item.status === 'blocked' && item.code === 'MODEL_BINDING_UNAVAILABLE');
export const modelBindingErrors = () => [{ path: '$.code', rule: 'model_binding_unverified', expected: MODEL_BINDING_FEEDBACK, value: 'MODEL_BINDING_UNAVAILABLE' }];

function addStatusCodeDescription(schema, description) {
  const text = description || STATUS_CODE_DESCRIPTION;
  schema.properties.status.description = text;
  schema.properties.code.description = text;
  schema.properties.result.properties.status.description = text;
  schema.properties.result.properties.code.description = text;
  return schema;
}

// One definition of the optional reopen-scope extension rows, shared by the worker schema and the final return validation.
export function addScopeExtensions(resultSchema, input) {
  if (!input?.context?.reopen_scope?.ids?.length) return resultSchema;
  resultSchema.properties.scope_extensions = { type: 'array', description: 'Optional rows outside the reopen scope that closing the gap needs (at most 10).', items: { type: 'object', additionalProperties: false, required: ['id', 'reason'], properties: { id: { type: 'string', minLength: 1 }, reason: { type: 'string', minLength: 20 } } } };
  return resultSchema;
}

// A user revision of the tactical design reports each thing the user asked for (request-items.mjs).
export function addRequestItems(resultSchema, input) {
  if (input?.skill !== 'tactical-design' || input.context?.user_revision !== true) return resultSchema;
  resultSchema.properties.request_items = { type: ['array', 'null'], description: 'Each separate thing the user asked for in this revision, and its state. already_met and not_done need a reason. null when no change was requested.', items: { type: 'object', additionalProperties: false, required: ['item', 'status', 'reason'], properties: { item: { type: 'string', minLength: 1 }, status: { type: 'string', enum: ['done', 'already_met', 'not_done'] }, reason: { type: ['string', 'null'] } } } };
  return resultSchema;
}

export async function writeOutputSchema({ root, input, prefix, path, provider = 'codex' }) {
  // Provider-specific schema changes are not allowed to fork the shared result contract.
  await loadProvider(provider);
  const directory = join(root, '.harness/schemas');
  const schema = JSON.parse(await readFile(join(directory, 'return.schema.json'), 'utf8'));
  delete schema.properties.execution_id;
  schema.required = schema.required.filter((key) => key !== 'execution_id');
  schema.properties.skill = { const: input.skill };
  delete schema.properties.result_ref;
  schema.required = schema.required.filter((key) => key !== 'result_ref');
  const flow = input.skill;
  const resultSchema = flow === 'workflow-compose' ? 'workflow-compose-result.schema.json' : `flows/${['spec-review', 'plan-review'].includes(flow) ? flow : 'common'}.schema.json`;
  schema.properties.result = JSON.parse(await readFile(join(directory, resultSchema), 'utf8'));
  const result = schema.properties.result.properties;
  addScopeExtensions(schema.properties.result, input);
  addRequestItems(schema.properties.result, input);
  if (result.request_items) schema.properties.result.required.push('request_items');
  // question.schema.json is the canonical question contract; flow result schemas only own the array constraints.
  if (result.questions) result.questions.items = JSON.parse(await readFile(join(directory, 'question.schema.json'), 'utf8'));
  delete result.execution_id;
  schema.properties.result.required = schema.properties.result.required.filter((key) => key !== 'execution_id');
  if (flow !== QUICK_FIX_STAGE) {
    for (const target of [schema.properties, result]) if (target.code?.enum) {
      target.code.enum = target.code.enum.filter((code) => code !== FULL_WORKFLOW_REQUIRED);
    }
  }
  delete result.commit_sha;
  for (const target of [schema.properties, result]) {
    if (target.status?.enum) target.status = { ...target.status, enum: target.status.enum.filter((status) => status !== 'cancelled') };
    if (target.code?.enum) target.code = { ...target.code, enum: target.code.enum.filter((code) => code !== 'CANCELLED') };
  }
  // Only the stages that own a revision path offer revision codes (revision-codes.mjs).
  const stageForRevision = input.context?.stage_id || flow;
  const offered = new Set(allowedRevisionCodes(stageForRevision));
  for (const target of [schema.properties, result]) if (target.code?.enum) target.code = { ...target.code, enum: target.code.enum.filter((code) => !Object.hasOwn(REVISION_OWNER_STAGE, code) || offered.has(code)) };
  if (IMPLEMENTATION_FLOWS.has(flow)) {
    schema.properties.result.required.push('unplanned_additions', 'commit_request');
    // Implementation only builds the approved Spec: it never asks the user. A missing decision goes back to requirements-fix.
    for (const target of [schema.properties, result]) if (target.code?.enum) target.code = { ...target.code, enum: target.code.enum.filter((code) => code !== 'USER_DECISION_REQUIRED') };
    if (result.questions) result.questions = { ...result.questions, maxItems: 0 };
  }
  else {
    delete result.unplanned_additions;
    if (COMMIT_REQUEST_FLOWS.has(flow)) schema.properties.result.required.push('commit_request');
    else delete result.commit_request;
  }
  // Structured output requires every property; earlier results without these fields stay valid in the stored schema.
  // A blocked / DEPENDENCY_INCOMPLETE result names the owner of the gap; the runner checks that pairing at finish (dependencyOwnerErrors).
  if (!['tactical-code', 'interface'].includes(flow)) delete result.test_runs;
  if (flow === 'frontend-implement') schema.properties.result.required.push('self_check'); else delete result.self_check;
  if (flow !== 'tactical-code') { delete result.ticket_progress; delete result.deferred_tickets; delete result.owner_ticket; delete result.other_dependency_gaps; delete result.foreign_paths; if (flow !== 'to-ticket') delete result.missing_contracts; }
  for (const key of ['owner_stage', 'dependency_gap']) if (result[key] && !schema.properties.result.required.includes(key)) schema.properties.result.required.push(key);
  // The runner records published Issues on to-ticket (ADR-016 D3c); no stage reports them.
  delete result.published_issues;
  // the domain-model section of tactical-design names one declared method per approved rule; the domain model gate checks it at finish.
  if (flow === 'tactical-design') { if (result.rule_coverage) schema.properties.result.required.push('rule_coverage'); }
  else delete result.rule_coverage;
  if (input.context?.plan_ids) {
    result.completed_plan_ids.items = { type: 'string', enum: input.context.plan_ids };
    schema.properties.result.required.push('completed_plan_ids');
  } else delete result.completed_plan_ids;
  const question = result.questions?.items;
  if (question?.properties?.decision_kind && !question.required.includes('decision_kind')) question.required = [...question.required, 'decision_kind'];
  const option = question?.properties?.options?.items;
  if (option?.properties?.evidence && !option.required.includes('evidence')) option.required = [...option.required, 'evidence'];
  // A new question gives the user its settled rules and why now, and each option its effect and example (questions.mjs assertQuestionContext).
  if (question?.properties?.context && !question.required.includes('context')) question.required = [...question.required, 'context'];
  // excludes names the options of other questions of the batch that cannot hold with this one (questions.mjs questionBatchProblems).
  for (const key of ['effect', 'example', 'excludes']) if (option?.properties?.[key] && !option.required.includes(key)) option.required = [...option.required, key];
  // scope_effect is declared by the requirements stages that ask content questions (questions.mjs assertQuestionContext); other stages do not carry it.
  if (option?.properties?.scope_effect) {
    if (stageCovers(flow, ['stakeholder-analysis', 'requirements-fix'])) { if (!option.required.includes('scope_effect')) option.required = [...option.required, 'scope_effect']; }
    else delete option.properties.scope_effect;
  }
  if (result.review_request) {
    // A review can run any sub-agent skill, that is, any skill whose document declares a setup tier.
    const skills = (await listDeclaredSkills(root)).filter((item) => !item.main_session).map((item) => item.skill);
    const profiles = (await readdir(join(root, '.codex/agents'))).filter((name) => name.endsWith('.toml')).map((name) => name.slice(0, -5));
    const item = result.review_request.anyOf.find((shape) => shape.type === 'object');
    item.properties.skill = { type: 'string', enum: skills, description: '실행할 skill ID' };
    item.properties.context_path.description = 'Path to a session-relative JSON file containing the review context, not a workspace document or directory.';
    item.properties.agent_profile = { type: item.properties.role.type, enum: item.properties.role.type.includes('null') ? [...profiles, 'default', null] : [...profiles, 'default'], description: '.codex/agents의 agent 프로필 ID' };
    delete item.properties.role;
    item.required = item.required.map((key) => key === 'role' ? 'agent_profile' : key);
  }
  const profile = input.context?.agent_profile || input.context?.role;
  const readOnly = profile && /^sandbox_mode\s*=\s*"read-only"\s*$/m.test(await readFile(join(root, '.codex/agents', `${profile}.toml`), 'utf8'));
  if (flow !== 'workflow-compose') {
    result.artifact_contents = { type: 'array', description: 'Optional new text reports for the final stage document writer. Do not write these reports to their final paths.', items: { type: 'object', additionalProperties: false, required: ['name', 'kind', 'content'], properties: { name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' }, kind: { type: 'string', minLength: 1 }, content: { type: 'string' } } } };
    if (readOnly) schema.properties.result.required.push('artifact_contents');
  }
  delete schema.$schema;
  delete schema.properties.result.$schema;
  if (!schema.required.includes('result')) schema.required.push('result');
  // Status/code pairing is part of the provider-neutral result contract.
  const revisionCodes = allowedRevisionCodes(stageForRevision).join('|');
  const outputSchema = addStatusCodeDescription(schema, STATUS_CODE_DESCRIPTION.replace(/\|SPEC_REVISION_REQUIRED\|PLAN_REVISION_REQUIRED\|IMPLEMENTATION_REVISION_REQUIRED/, revisionCodes ? `|${revisionCodes}` : ''));
  const artifacts = outputSchema.properties.result.properties.artifacts;
  const previousArtifact = artifacts.items;
  artifacts.items = {
    ...previousArtifact,
    required: previousArtifact.required.filter((key) => key !== 'sha256'),
    description: 'Provide base, path and kind. Omit sha256; the runner fingerprints artifacts when it saves the result.',
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try { await writeFile(path, JSON.stringify(outputSchema) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Output schema must be a regular unshared file');
    const existing = JSON.parse(await readFile(path, 'utf8'));
    // Prepared executions keep the question contract they started with; these two fields were added later and remain optional.
    const existingQuestion = existing.properties?.result?.properties?.questions?.items;
    const nextQuestion = outputSchema.properties?.result?.properties?.questions?.items;
    for (const key of ['gap_ref', 'follows_from']) {
      if (nextQuestion?.properties?.[key] && !existingQuestion?.properties?.[key]) delete nextQuestion.properties[key];
    }
    // A run prepared before rule_coverage existed keeps its schema, and the domain model gate then asks for no coverage.
    if (flow === 'tactical-design' && !existing.properties?.result?.properties?.rule_coverage) {
      delete outputSchema.properties.result.properties.rule_coverage;
      outputSchema.properties.result.required = outputSchema.properties.result.required.filter((key) => key !== 'rule_coverage');
    }
    // The same for request_items.
    if (outputSchema.properties.result.properties.request_items && !existing.properties?.result?.properties?.request_items) {
      delete outputSchema.properties.result.properties.request_items;
      outputSchema.properties.result.required = outputSchema.properties.result.required.filter((key) => key !== 'request_items');
    }
    if (isDeepStrictEqual(existing, outputSchema)) return;
    const beforeDocumentWriter = structuredClone(outputSchema);
    const priorResult = beforeDocumentWriter.properties.result.properties;
    if (readOnly) delete priorResult.artifact_contents.description;
    else delete priorResult.artifact_contents;
    if (isDeepStrictEqual(existing, beforeDocumentWriter)) return;
    // A prepared execution may already have the previous schema on disk.
    artifacts.items = previousArtifact;
    if (!isDeepStrictEqual(existing, outputSchema)) throw new Error('Existing output schema does not match the execution');
  }
}

// Validate only JSON shape; execution identity, artifacts and lifecycle remain separate checks.
export function validateOutputFormat(value, schema) {
  const check = (item, shape, path) => {
    const errors = [];
    const add = (rule, expected, actual = item) => errors.push({ path, rule, expected, value: actual === undefined ? null : actual, ...(actual === undefined ? { missing: true } : {}) });
    const allowed = new Set(['$schema', 'type', 'const', 'enum', 'required', 'properties', 'additionalProperties', 'items', 'minLength', 'minimum', 'pattern', 'oneOf', 'anyOf', 'minItems', 'maxItems', 'uniqueItems', 'description', 'title']);
    for (const key of Object.keys(shape)) if (!allowed.has(key)) throw new Error(`Unsupported schema constraint: ${key}`);
    for (const key of ['anyOf', 'oneOf']) if (shape[key]) {
      const branches = shape[key].map((branch) => check(item, branch, path));
      const matches = branches.filter((branch) => branch.length === 0).length;
      if (key === 'anyOf' ? matches === 0 : matches !== 1) {
        const currentType = item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item;
        const typed = shape[key].map((branch, index) => ({ branch, errors: branches[index] })).filter(({ branch }) => !branch.type || [branch.type].flat().includes(currentType));
        const best = (typed.length ? typed.map(({ errors }) => errors) : branches).slice().sort((a, b) => a.length - b.length)[0];
        if (best?.length) errors.push(...best); else add(key, key === 'oneOf' ? 'exactly one matching shape' : 'a matching shape');
      }
    }
    if ('const' in shape && item !== shape.const) add('const', shape.const);
    if (shape.enum && !shape.enum.includes(item)) add('enum', shape.enum);
    const type = item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item;
    if (shape.type && ![shape.type].flat().includes(type) && !([shape.type].flat().includes('integer') && Number.isInteger(item))) { add('type', shape.type); return errors; }
    if (type === 'string') {
      if (shape.minLength && item.length < shape.minLength) add('minLength', shape.minLength);
      if (shape.pattern && !new RegExp(shape.pattern).test(item)) add('pattern', shape.pattern);
    }
    if (typeof item === 'number' && shape.minimum !== undefined && item < shape.minimum) add('minimum', shape.minimum);
    if (type === 'object') {
      for (const key of shape.required || []) if (!Object.hasOwn(item, key)) errors.push({ path: `${path}.${key}`, rule: 'required', expected: true, value: null, missing: true });
      for (const [key, value] of Object.entries(item)) {
        if (shape.properties?.[key]) errors.push(...check(value, shape.properties[key], `${path}.${key}`));
        else if (shape.additionalProperties === false) errors.push({ path: `${path}.${key}`, rule: 'additionalProperties', expected: false, value });
      }
    }
    if (type === 'array') {
      if (shape.minItems !== undefined && item.length < shape.minItems) add('minItems', shape.minItems);
      if (shape.maxItems !== undefined && item.length > shape.maxItems) add('maxItems', shape.maxItems);
      if (shape.uniqueItems && new Set(item.map((entry) => JSON.stringify(entry))).size !== item.length) add('uniqueItems', true);
      if (shape.items) item.forEach((entry, index) => errors.push(...check(entry, shape.items, `${path}[${index}]`)));
    }
    return errors;
  };
  const errors = check(value, schema, '$');
  return { valid: errors.length === 0, errors };
}
