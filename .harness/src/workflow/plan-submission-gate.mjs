import { inspectReviewHistory } from './review-attempts.mjs';

const INSTRUCTION = 'Run `harness-plan-review.mjs begin` again now. Fix every structure finding it reports in the plan documents this stage owns (requirement ownership duplicates and missing ids, rows that differ from tactical-design.md); those cost no review round. Then start the plan_ticket_reviewer helpers it names, then the plan_reviewer, and fix review findings in the revision loop. An older result.json from a previous execution does not describe the current budget. Return failed only for a cause outside to-ticket authority, and name that cause.';

// A to-ticket worker that gives up while a plan review can still begin repairs in place instead of ending the execution.
export async function planSubmissionGate({ root, planSetId, input, raw }) {
  if (input?.skill !== 'to-ticket' || !planSetId || !raw) return { rejection: null };
  const gaveUp = raw.status === 'failed' || (raw.status === 'action_required' && raw.code === 'PLAN_REVISION_REQUIRED');
  if (!gaveUp || (Array.isArray(raw.questions) && raw.questions.length)) return { rejection: null };
  let history;
  try { history = await inspectReviewHistory({ root, scope: `plan-${planSetId}` }); } catch { return { rejection: null }; }
  if (history.next_admission_requires_resolution) return { rejection: null };
  const remaining = history.budget?.remaining;
  const message = `A plan review can still begin (${remaining === null || remaining === undefined ? 'unlimited' : remaining} review rounds remain), so ${raw.status === 'failed' ? 'failed' : 'PLAN_REVISION_REQUIRED'} is not accepted yet.`;
  return { rejection: { gate: 'plan_review_still_available', errors: [{ code: 'PLAN_REVIEW_STILL_AVAILABLE', message, path: '$', rule: `PLAN_REVIEW_STILL_AVAILABLE: ${message} ${INSTRUCTION}` }], instruction: INSTRUCTION } };
}
