// The exact reviewers a tactical-design or interface worker must start now: how many design_consistency_reviewers first, then how many
// tactical_contract_reviewers and for which shards. One source for the Codex launch line, the Claude repair message and the denial texts.
import { carriedAssignment, completeShards, reviewShardCount, tacticalContractSnapshot, tacticalReviewAssignment } from './tactical-contract-review.mjs';
import { designRuleStatus, ruleShards } from './design-rule-check.mjs';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function reviewStartText({ ruleCheckPending, shardsToStart }) {
  const steps = [];
  if (ruleCheckPending > 0) steps.push(`first start exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')} in parallel and wait until they stop`);
  if (shardsToStart.length) steps.push(`${ruleCheckPending > 0 ? 'then ' : ''}start exactly ${plural(shardsToStart.length, 'tactical_contract_reviewer')} in parallel (review shard${shardsToStart.length === 1 ? '' : 's'} ${shardsToStart.join(', ')}; Harness assigns each its shard) and start no more`);
  if (!steps.length) return 'No reviewer is needed; submit your complete result again.';
  return `${steps.join(', ')[0].toUpperCase()}${steps.join(', ').slice(1)}.`;
}

export async function reviewStartPlan({ root, planSetId, executionId, mode }) {
  let ruleCheckPending = 0;
  if (mode === 'design') {
    try {
      const { pending } = await designRuleStatus({ root, planSetId, executionId });
      if (pending.length) ruleCheckPending = Math.max(1, ruleShards(pending).length);
    } catch { /* an unreadable rule status leaves the contract-review plan alone */ }
  }
  let shardsToStart = [];
  let unknown = false;
  try {
    const full = await tacticalReviewAssignment({ root, planSetId, executionId, mode, withFacts: false });
    const snapshot = await tacticalContractSnapshot({ root, planSetId, executionId, mode });
    const { plan, assignment } = await carriedAssignment({ root, planSetId, executionId, mode, assignment: full, snapshot });
    const n = plan.carried_all ? 0 : reviewShardCount(assignment.required_ids);
    const done = await completeShards({ root, executionId, snapshot });
    shardsToStart = Array.from({ length: n }, (_, i) => i + 1).filter((k) => !done.has(k));
  } catch { unknown = true; }
  // A pending rule check comes first: fixing a rule changes the design and would make a contract review stale.
  // An unreadable plan never says "no reviewer is needed": the worker starts one and Harness assigns or denies it with the exact rest.
  if (unknown) return { ruleCheckPending, shardsToStart: null, text: `${ruleCheckPending > 0 ? `First start exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')} and wait until they stop, then start` : 'Start'} one tactical_contract_reviewer; Harness assigns its shard or tells you exactly what remains.` };
  return { ruleCheckPending, shardsToStart, text: reviewStartText({ ruleCheckPending, shardsToStart }) };
}
