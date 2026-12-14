#!/usr/bin/env node
// Deterministic gate of the tactical design flow: it checks the whole tactical-design.md of a plan set against requirements.md.
// The runner runs it once, when tactical-design reports completed/OK, and rejects the result
// while it fails; no stage runs it. This command runs the same check by hand, for example to see what the runner will say, or for a relaunched stage to see which earlier-stage errors still stand.
// The checks live in the workflow module.
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { legacyMergedStages } from '../../.harness/src/workflow/worktree-stages.mjs';
import { checkTacticalDesign, checkWorkspaceTacticalDesign, checkRuleCoverage, readContextDesign, planSetDocument, loadCarriedCoverage, mergeRuleCoverage } from '../../.harness/src/workflow/domain-model-gate.mjs';

export { checkTacticalDesign, parseRequirements, parseTables } from '../../.harness/src/workflow/domain-model-gate.mjs';

const USAGE = 'Usage: harness-domain-model-check.mjs --workspace-root <absolute-workspace-root> | --requirements <path> --tactical-design <path> [--result <path>]';

// Without the stage environment the check still reads the drafts of the stage that is running, not only published files.
async function orchestratorState(root) {
  for (const name of ['workflow.json', 'state.json']) {
    try {
      const document = JSON.parse(await readFile(join(root, '.io/runtime/orchestrator', name), 'utf8'));
      return document.state || document;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--workspace-root', '--requirements', '--tactical-design', '--result'].includes(args[i]) || args[i + 1] === undefined) throw new Error(USAGE);
    options[args[i].slice(2)] = args[i + 1];
  }
  let verdict, requirements, tacticalDesign, carried;
  if (options.requirements && options['tactical-design']) {
    requirements = await readFile(options.requirements, 'utf8');
    tacticalDesign = await readFile(options['tactical-design'], 'utf8');
    verdict = checkTacticalDesign({ requirements, tacticalDesign });
  } else {
    const root = options['workspace-root'];
    if (!isAbsolute(root || '')) throw new Error(`--workspace-root must be an absolute path. ${USAGE}`);
    const { parseWorktreeRecord } = await import('../../.harness/src/workflow/worktrees.mjs');
    const record = parseWorktreeRecord(await readFile(join(root, '.io/worktree.json'), 'utf8'));
    if (await realpath(root) !== await realpath(record.workspace)) throw new Error('Workspace does not match worktree.json');
    const state = await orchestratorState(root), running = state?.stages?.[state.current_stage];
    const draftExecutionId = process.env.HARNESS_STAGE_EXECUTION_ID || (running?.status === 'running' ? running.execution_id : undefined);
    verdict = await checkWorkspaceTacticalDesign({ root, planSetId: record.plan_set_id, draftExecutionId });
    if (options.result && !verdict.skipped) {
      requirements = (await planSetDocument(root, record.plan_set_id, 'requirements.md', draftExecutionId)).text;
      tacticalDesign = (await planSetDocument(root, record.plan_set_id, 'tactical-design.md', draftExecutionId)).text;
      if (draftExecutionId) carried = await loadCarriedCoverage({ root, session_directory: join(root, '.io'), stages: legacyMergedStages(state?.stages || {}), executionId: draftExecutionId });
    }
  }
  if (options.result && !verdict.skipped && requirements != null && tacticalDesign != null) {
    const submission = JSON.parse(await readFile(options.result, 'utf8'));
    const contexts = readContextDesign(tacticalDesign);
    if (contexts) {
      const errors = checkRuleCoverage({ requirements, contexts, coverage: mergeRuleCoverage({ requirements, contexts, coverage: submission.result?.rule_coverage, previous: carried?.coverage }) });
      verdict = { ...verdict, ok: verdict.ok && errors.length === 0, errors: [...verdict.errors, ...errors], ...(carried ? { carry_source: carried.execution_id } : {}) };
    }
  }
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  if (!verdict.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
