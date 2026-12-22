// A ticket of a tactical-code batch that is left undone goes into result.deferred_tickets. A deferral that names no owner
// was accepted as it was: "the design has no contract for this" then reran the same ticket into the same claim. A deferral
// now follows the rules of a blocked handback: a completed prerequisite ticket (owner_ticket, checked by the handback
// review) or a design stage with the exact names it does not settle (missing_contracts, checked against the documents).
// Anything else is the run's own work. After two refusals the result is taken: a worker that cannot repair it must not loop.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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

// After the result is accepted: each deferral to a design stage that passes the document check is kept as a deferred design
// gap, like a blocked design handback of a single ticket. The ticket is then not startable; when no ticket is, the runner
// reopens the earliest design owner with every deferred gap (harness.mjs). The record is a blocked result of that ticket
// alone, written beside the execution, so the reopen reads it as it reads a blocked result.
export async function recordDesignDeferrals({ root, input, raw, session }) {
  if (input?.skill !== 'tactical-code' || raw?.status === 'blocked') return [];
  const planSetId = input.context?.plan_set_id;
  const list = Array.isArray(raw?.result?.deferred_tickets) ? raw.result.deferred_tickets : [];
  if (!planSetId || !list.length) return [];
  const { designHandbackErrors, ownerStageChoices } = await import('./stage-reopen.mjs');
  const { readDeferredGaps, writeDeferredGaps } = await import('./deferred-design-gaps.mjs');
  const design = ownerStageChoices('tactical-code').filter((stage) => stage !== 'tactical-code');
  const { directory } = stageExecutionPaths(root, input.execution_id, { create: false });
  const recorded = [];
  for (const entry of list) {
    const stage = typeof entry?.owner_stage === 'string' && entry.owner_stage ? canonicalStageId(entry.owner_stage) : null;
    if (typeof entry?.ticket !== 'string' || entry.owner_ticket || !stage || !design.includes(stage)) continue;
    const one = { ...input, context: { ...input.context, plan_ids: [entry.ticket], plan_id: entry.ticket } };
    if (await designHandbackErrors({ root, input: one, raw: { result: { owner_stage: stage, missing_contracts: entry.missing_contracts } } })) continue;
    const gap = String(entry.dependency_gap ?? '').trim() || `missing: ${entry.missing_contracts.join(', ')}`;
    const name = `deferred-${entry.ticket.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), `${JSON.stringify({ schema_version: 1, skill: 'tactical-code', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: gap, owner_stage: stage, owner_ticket: null, dependency_gap: gap, missing_contracts: entry.missing_contracts, completed_plan_ids: [] }, null, 2)}\n`);
    recorded.push({ plan_id: entry.ticket, owner_stage: stage, gap, execution_id: input.execution_id, result_ref: `runtime/executions/${input.execution_id}/${name}`, result_session_directory: session });
  }
  if (!recorded.length) return [];
  const all = readDeferredGaps(root);
  const ids = new Set(recorded.map((item) => item.plan_id));
  all[planSetId] = [...(all[planSetId] || []).filter((item) => !ids.has(item.plan_id)), ...recorded];
  writeDeferredGaps(root, all);
  return recorded;
}
