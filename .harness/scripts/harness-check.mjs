#!/usr/bin/env node
// ADR-016 D3a self-check: `node .harness/scripts/harness-check.mjs --section <old-stage-id> [--plan-set-id <id>]`.
// Runs the document checks the old stage's finish ran, reusing the gate functions, and prints a JSON list of
// { code, why, fix }. Exits 1 when the list is not empty. `--section <merged-id>` runs every part's checks.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkRequirementsDocument } from '../src/workflow/requirements-document-gate.mjs';
import { checkStakeholderAnalysis } from '../src/workflow/stakeholder-analysis-gate.mjs';
import { findExecutionInput } from '../src/workflow/execution-input.mjs';
import { withFix } from '../src/workflow/gate-error.mjs';
import { checkWorkspaceTacticalDesign, FINAL_TACTICAL_STAGE } from '../src/workflow/domain-model-gate.mjs';
import { WORKTREE_STAGE, TACTICAL_DESIGN_PARTS, stagePartsOf } from '../src/workflow/worktree-stages.mjs';

const read = async (path) => { try { return await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

export async function sectionErrors({ root, section, planSetId, request = null }) {
  const dir = join(root, 'docs/specs', planSetId);
  const requirements = await read(join(dir, 'requirements.md'));
  const analysis = await read(join(dir, 'stakeholder-analysis.md'));
  const errors = [];
  for (const part of stagePartsOf(section)) {
    // ADR-016 D3b: a tactical section runs the old stage's gate; context-boundary was the final stage and checks the whole document.
    // Section checks are per-document: cross-document traceability rules (context-map delivery) run at stage finish.
    if (TACTICAL_DESIGN_PARTS.includes(part)) {
      const stage = part === WORKTREE_STAGE.CONTEXT_BOUNDARY ? FINAL_TACTICAL_STAGE : part;
      const verdict = await checkWorkspaceTacticalDesign({ root, planSetId, stage, crossDocument: false });
      errors.push(...(verdict.errors ?? []).map((error) => withFix(error, { document: 'tactical-design.md' })));
      continue;
    }
    if (part === WORKTREE_STAGE.STAKEHOLDER_ANALYSIS) {
      if (analysis === null) { errors.push({ code: 'DOCUMENT_MISSING', why: 'stakeholder-analysis.md is missing', fix: `Write docs/specs/${planSetId}/stakeholder-analysis.md` }); continue; }
      if (typeof request !== 'string' || !request.trim()) { errors.push({ code: 'REQUEST_MISSING', why: 'The workflow request (the workflow-compose input scope) could not be read, so the analysis cannot be checked against it', fix: 'Run harness-check from the workflow root after workflow-compose has run' }); continue; }
      const verdict = checkStakeholderAnalysis({ request, analysis, status: 'completed', requirements, root });
      errors.push(...(verdict.errors ?? []).map((error) => withFix(error, { document: 'stakeholder-analysis.md' })));
      continue;
    }
    if (requirements === null) { errors.push({ code: 'DOCUMENT_MISSING', why: 'requirements.md is missing', fix: `Write docs/specs/${planSetId}/requirements.md` }); continue; }
    const verdict = checkRequirementsDocument({ requirements, stage: part, complete: true, analysis });
    errors.push(...verdict.errors.map((error) => withFix(error, { document: 'requirements.md' })));
  }
  return errors.map(({ code, why, fix, owner_stage }) => ({ code, why, fix, ...(owner_stage ? { owner_stage } : {}) }));
}

async function main(argv) {
  const arg = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : null; };
  const section = arg('--section');
  const root = resolve(arg('--root') ?? process.cwd());
  const state = JSON.parse(await read(join(root, '.io/runtime/orchestrator/state.json')) ?? '{}');
  const compose = state?.stages?.['workflow-compose'];
  const planSetId = arg('--plan-set-id') ?? compose?.plan_set_id ?? null;
  // The request the stakeholder analysis answers: the workflow input that workflow-compose recorded.
  const request = compose?.execution_id ? await findExecutionInput(root, compose.execution_id).then(({ input }) => input.scope ?? null, () => null) : null;
  if (!section || !planSetId) {
    process.stderr.write('Usage: harness-check.mjs --section <stage-id> [--plan-set-id <id>] [--root <dir>]\n');
    return 2;
  }
  const errors = await sectionErrors({ root, section, planSetId, request });
  process.stdout.write(`${JSON.stringify(errors, null, 2)}\n`);
  return errors.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
