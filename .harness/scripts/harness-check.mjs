#!/usr/bin/env node
// ADR-016 D3a self-check: `node .harness/scripts/harness-check.mjs --section <old-stage-id> [--plan-set-id <id>]`.
// Runs the document checks the old stage's finish ran, reusing the gate functions, and prints a JSON list of
// { code, why, fix }. Exits 1 when the list is not empty. `--section <merged-id>` runs every part's checks.
import { joinRequirements, REQUIREMENTS_REVIEW_DOCUMENT } from '../src/workflow/requirements-review.mjs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkRequirementsDocument } from '../src/workflow/requirements-document-gate.mjs';
import { checkStakeholderAnalysis, discussionLedger } from '../src/workflow/stakeholder-analysis-gate.mjs';
import { findExecutionInput } from '../src/workflow/execution-input.mjs';
import { withFix } from '../src/workflow/gate-error.mjs';
import { checkWorkspaceTacticalDesign, FINAL_TACTICAL_STAGE, stakeholderAnalysisSkipped } from '../src/workflow/domain-model-gate.mjs';
import { workspaceStrategyErrors } from '../src/workflow/strategic-map.mjs';
import { bizItems } from '../src/workflow/requirements-json.mjs';
import { WORKTREE_STAGE, TACTICAL_DESIGN_PARTS, stagePartsOf } from '../src/workflow/worktree-stages.mjs';
import { recordSectionCheck } from '../src/workflow/section-check-record.mjs';
import { cliContext } from '../src/workflow/cli-context.mjs';

const read = async (path) => { try { return await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

export async function sectionErrors({ root, section, planSetId, request = null, draftRoot = null, draftExecutionId = null }) {
  const dir = join(root, 'docs/specs', planSetId);
  const document = async (name) => (draftRoot ? await read(join(draftRoot, 'docs/specs', planSetId, name)) : null) ?? await read(join(dir, name));
  const requirements = joinRequirements(await document('requirements.md'), await document(REQUIREMENTS_REVIEW_DOCUMENT));
  const analysis = await document('stakeholder-analysis.md');
  const errors = [];
  for (const part of stagePartsOf(section)) {
    // ADR-016 D3b: a tactical section runs the old stage's gate; context-boundary was the final stage and checks the whole document.
    // Section checks are per-document: cross-document traceability rules (context-map delivery) run at stage finish.
    if (TACTICAL_DESIGN_PARTS.includes(part)) {
      const stage = part === WORKTREE_STAGE.CONTEXT_BOUNDARY ? FINAL_TACTICAL_STAGE : part;
      const verdict = await checkWorkspaceTacticalDesign({ root, planSetId, stage, draftExecutionId, crossDocument: false });
      errors.push(...(verdict.errors ?? []).map((error) => withFix(error, { document: 'tactical-design.md' })));
      continue;
    }
    if (part === WORKTREE_STAGE.STAKEHOLDER_ANALYSIS) {
      if (analysis === null) { errors.push({ code: 'DOCUMENT_MISSING', why: 'stakeholder-analysis.md is missing', fix: `Write docs/specs/${planSetId}/stakeholder-analysis.md` }); continue; }
      if (typeof request !== 'string' || !request.trim()) { errors.push({ code: 'REQUEST_MISSING', why: 'The workflow request (the workflow-compose input scope) could not be read, so the analysis cannot be checked against it', fix: 'Run harness-check from the workflow root after workflow-compose has run' }); continue; }
      const verdict = checkStakeholderAnalysis({ request, analysis, status: 'completed', requirements, root, discussion: discussionLedger(join(root, '.io'), planSetId) });
      errors.push(...(verdict.errors ?? []).map((error) => withFix(error, { document: 'stakeholder-analysis.md' })));
      continue;
    }
    if (requirements === null) { errors.push({ code: 'DOCUMENT_MISSING', why: 'requirements.md is missing', fix: `Write docs/specs/${planSetId}/requirements.md` }); continue; }
    const verdict = checkRequirementsDocument({ requirements, stage: part, complete: true, analysis });
    errors.push(...verdict.errors.map((error) => withFix(error, { document: 'requirements.md' })));
    if (part === WORKTREE_STAGE.BOUNDED_CONTEXT && !stakeholderAnalysisSkipped(analysis ?? '')) {
      const markdown = await document('requirements.md');
      errors.push(...workspaceStrategyErrors({ root, planSetId, requirements: markdown, business: bizItems(null, null, { markdown }).map((item) => item.id), draftRoot }).map((error) => withFix(error, { document: error.path })));
    }
  }
  return errors.map(({ code, why, fix, owner_stage }) => ({ code, why, fix, ...(owner_stage ? { owner_stage } : {}) }));
}

// The sections of a merged stage whose self-check fails on the current text.
export async function failingSections({ stageId, ...args }) {
  const failing = [];
  for (const section of stagePartsOf(stageId)) if ((await sectionErrors({ ...args, section })).length) failing.push(section);
  return failing;
}

async function main(argv) {
  const arg = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : null; };
  const section = arg('--section');
  const root = resolve(arg('--root') ?? process.cwd());
  const raw = JSON.parse(await read(join(root, '.io/runtime/orchestrator/state.json')) ?? '{}');
  const state = raw.state ?? raw;
  const compose = state?.stages?.['workflow-compose'];
  const executionId = arg('--execution-id') ?? process.env.HARNESS_STAGE_EXECUTION_ID ?? null;
  let input = null;
  if (executionId) {
    try { ({ input } = await findExecutionInput(root, executionId)); }
    catch (error) { process.stderr.write(`Cannot read execution input ${executionId}: ${error.message}\n`); return 2; }
  }
  const planSetId = arg('--plan-set-id') ?? input?.context?.plan_set_id ?? cliContext(root).plan_set_id ?? compose?.plan_set_id ?? null;
  // The request the stakeholder analysis answers: the workflow input that workflow-compose recorded.
  const request = input?.scope ?? (compose?.execution_id ? await findExecutionInput(root, compose.execution_id).then(({ input }) => input.scope ?? null, () => null) : null);
  if (!section || !planSetId) {
    process.stderr.write(!section ? 'Missing --section <stage-id>.\n' : 'Cannot determine plan set; run in its worktree or provide --plan-set-id <id>.\n');
    process.stderr.write('Usage: harness-check.mjs --section <stage-id> [--execution-id <id>] [--plan-set-id <id>] [--root <dir>]\n');
    return 2;
  }
  const errors = await sectionErrors({ root, section, planSetId, request, draftRoot: input?.context?.document_draft_root ?? null, draftExecutionId: input?.context?.document_draft_root ? executionId : null });
  if (!errors.length && executionId) await recordSectionCheck(root, executionId, section).catch((error) => process.stderr.write(`Cannot record the passed section check: ${error.message}\n`));
  process.stdout.write(`${JSON.stringify(errors, null, 2)}\n`);
  // The launch line cannot know how much the worker will change; after the last section check the number of reviewers is known.
  if (!errors.length && executionId && section === WORKTREE_STAGE.CONTEXT_BOUNDARY && input?.skill === 'tactical-design') {
    const plan = await (await import('../src/workflow/review-start-line.mjs')).reviewStartPlan({ root, planSetId, executionId, mode: 'design' }).catch(() => null);
    if (plan?.shardsToStart?.length > 1) process.stderr.write(`Review after all edits: ${plan.text}\n`);
  }
  return errors.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
