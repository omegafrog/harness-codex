// The exact reviewers a tactical-design or interface worker must start now, all in one parallel round: how many design_consistency_reviewers
// and how many tactical_contract_reviewers for which shards. One source for the Codex launch line, the Claude repair message and the denial texts.
import { carriedAssignment, completeShards, reviewShardCount, tacticalContractSnapshot, tacticalReviewAssignment } from './tactical-contract-review.mjs';
import { designRuleStatus, ruleShards } from './design-rule-check.mjs';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function reviewStartText({ ruleCheckPending, shardsToStart }) {
  const steps = [];
  if (ruleCheckPending > 0) steps.push(`exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')}`);
  if (shardsToStart.length) steps.push(`exactly ${plural(shardsToStart.length, 'tactical_contract_reviewer')} (review shard${shardsToStart.length === 1 ? '' : 's'} ${shardsToStart.join(', ')}; Harness assigns each its shard)`);
  if (!steps.length) return 'No reviewer is needed; submit your complete result again.';
  const together = steps.length > 1 ? ' together as one review round' : ' in parallel';
  return `Start ${steps.join(' and ')}${together} and start no more. Wait until all of them stop, then fix everything they report in one batch.`;
}

// What a tactical-design worker reads at launch when it continues from an already reviewed text; null when a full first round is due.
export async function designRecheckLine({ root, planSetId, executionId }) {
  const { ensureDesignLedger } = await import('./design-review-ledger.mjs');
  const ledger = await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null);
  if (!ledger) return null;
  const open = ledger.findings.filter((f) => f.status === 'open');
  return `Independent review: the last reviewed text of this design is the baseline, so only what you change is reviewed. ${open.length ? `Open findings to close with your edits:\n${open.map((f) => `- ${f.id} (${f.owner_stage}): ${f.summary}`).join('\n')}\n` : ''}Make all edits first, in every place that states the changed contract or rule, and run the section self-checks. Then start exactly 1 tactical_contract_reviewer and no design_consistency_reviewer: Harness hands it the changed sentences, the rules they state and the open findings. Do not edit while it runs. Fix what it reports in one batch and start one more only if you edited`;
}

export async function reviewStartPlan({ root, planSetId, executionId, mode }) {
  let ruleCheckPending = 0;
  if (mode === 'design') {
    const { ensureDesignLedger, settleDesignLedger } = await import('./design-review-ledger.mjs');
    const ledger = await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null);
    if (ledger) {
      const { pending, ruleReviewers } = await settleDesignLedger({ root, planSetId, executionId, ledger });
      return { ruleCheckPending: ruleReviewers, shardsToStart: pending, text: reviewStartText({ ruleCheckPending: ruleReviewers, shardsToStart: pending }) };
    }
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
  // An unreadable plan never says "no reviewer is needed": the worker starts one and Harness assigns or denies it with the exact rest.
  if (unknown) return { ruleCheckPending, shardsToStart: null, text: `Start ${ruleCheckPending > 0 ? `exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')} and ` : ''}one tactical_contract_reviewer in parallel; Harness assigns its shard or tells you exactly what remains.` };
  return { ruleCheckPending, shardsToStart, text: reviewStartText({ ruleCheckPending, shardsToStart }) };
}
