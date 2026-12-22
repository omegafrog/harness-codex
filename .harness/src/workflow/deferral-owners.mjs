// A ticket of a tactical-code batch that is left undone goes into result.deferred_tickets. A deferral that names no owner
// was accepted as it was: "the design has no contract for this" then reran the same ticket into the same claim. A deferral
// now follows the rules of a blocked handback: a completed prerequisite ticket (owner_ticket, checked by the handback
// review) or a design stage with the exact names it does not settle (missing_contracts, checked against the documents).
// Anything else is the run's own work. After two refusals the result is taken: a worker that cannot repair it must not loop.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stageExecutionPaths } from './session-output.mjs';
import { canonicalStageId } from './worktree-stages.mjs';

const MAX_REFUSALS = 2;

export async function deferralOwnerRejection({ root, input, raw }) {
  if (input?.skill !== 'tactical-code' || raw?.status === 'blocked' || raw?.result?.questions?.length) return null;
  const list = Array.isArray(raw?.result?.deferred_tickets) ? raw.result.deferred_tickets : [];
  if (!list.length) return null;
  const { designHandbackErrors, ownerStageChoices } = await import('./stage-reopen.mjs');
  const design = ownerStageChoices('tactical-code').filter((stage) => stage !== 'tactical-code');
  const problems = [];
  for (const [at, entry] of list.entries()) {
    const where = `deferred_tickets[${at}] (${entry?.ticket ?? 'no ticket'})`;
    if (typeof entry?.owner_ticket === 'string' && entry.owner_ticket) continue;
    const stage = typeof entry?.owner_stage === 'string' && entry.owner_stage ? canonicalStageId(entry.owner_stage) : null;
    if (stage && design.includes(stage)) {
      const one = { ...input, context: { ...input.context, plan_ids: [entry.ticket], plan_id: entry.ticket } };
      const errors = await designHandbackErrors({ root, input: one, raw: { result: { owner_stage: stage, missing_contracts: entry.missing_contracts } } });
      for (const error of errors || []) problems.push(`${where}: ${error.expected}`);
      continue;
    }
    problems.push(`${where} names no owner: neither owner_ticket nor a design stage in owner_stage`);
  }
  if (!problems.length) return null;
  const { directory } = stageExecutionPaths(root, input.execution_id, { create: false });
  const recordPath = join(directory, 'deferral-owners.json');
  const refusals = Number(await readFile(recordPath, 'utf8').then((text) => JSON.parse(text).refusals, () => 0)) || 0;
  await writeFile(recordPath, `${JSON.stringify({ refusals: refusals + 1, problems }, null, 2)}\n`);
  if (refusals >= MAX_REFUSALS) return null;
  return {
    gate: 'deferral_owner_check',
    message: problems.join('; '),
    instruction: 'A ticket of this assignment that is not finished is this run\'s own work: implement it now, with its implementer (followup) or yourself. Defer it only for a blocker outside the assignment, named the way a blocked handback names it: code a completed prerequisite ticket lacks (owner_stage tactical-code, owner_ticket, dependency_gap), or a contract the design does not settle (owner_stage the design stage, missing_contracts with the exact names the ticket cites, dependency_gap).',
  };
}
