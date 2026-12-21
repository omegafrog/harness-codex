import { inspectReviewHistory } from './review-attempts.mjs';
import { openPlanWork, openPlanWorkText, workBeforeHandback, designFindingsLeftOut } from './plan-open-work.mjs';

const INSTRUCTION = 'Run `harness-plan-review.mjs begin` again now. Fix every structure finding it reports in the plan documents this stage owns (requirement ownership duplicates and missing ids, rows that differ from tactical-design.md); those cost no review round. Then start the plan_ticket_reviewer helpers it names, then the plan_reviewer, and fix review findings in the revision loop. An older result.json from a previous execution does not describe the current budget. Return failed only for a cause outside to-ticket authority, and name that cause.';

// A to-ticket worker that gives up while a plan review can still begin repairs in place instead of ending the execution.
export async function planSubmissionGate({ root, planSetId, input, raw }) {
  if (input?.skill !== 'to-ticket' || !planSetId || !raw) return { rejection: null };
  // A gap in a design document does not excuse the plan's own findings: handing back before touching them re-runs the whole
  // design and returns here with the same findings open.
  if (raw.status === 'blocked' && raw.code === 'DEPENDENCY_INCOMPLETE') {
    const work = await workBeforeHandback({ root, planSetId, executionId: input.execution_id });
    if (!work) {
      const left = await designFindingsLeftOut({ root, planSetId, executionId: input.execution_id, result: raw.result });
      if (!left) return { rejection: null };
      const instruction = `Name all of them in this one hand-back: their rule ids or contracts in missing_contracts and one sentence each in dependency_gap; when a finding does not hold any more, say why in that sentence. Then submit the same result again.\n\n${left}`;
      const message = 'The hand-back leaves out open findings that a design stage owns, so the design would be reopened again for them.';
      return { rejection: { gate: 'design_findings_left_out', errors: [{ code: 'DESIGN_FINDINGS_LEFT_OUT', message, path: '$', rule: `DESIGN_FINDINGS_LEFT_OUT: ${message} ${instruction}` }], instruction } };
    }
    const instruction = `Fix the plan's own open findings below in this same run, without ending your turn. Hand a gap to a design stage only for what is still open after that, all gaps together in one result.\n\n${work}`;
    const message = 'The plan documents this stage owns still have findings that no design stage can fix, so the hand-back is not accepted yet.';
    return { rejection: { gate: 'plan_work_before_handback', errors: [{ code: 'PLAN_WORK_BEFORE_HANDBACK', message, path: '$', rule: `PLAN_WORK_BEFORE_HANDBACK: ${message} ${instruction}` }], instruction } };
  }
  const gaveUp = raw.status === 'failed' || (raw.status === 'action_required' && raw.code === 'PLAN_REVISION_REQUIRED');
  if (!gaveUp || (Array.isArray(raw.questions) && raw.questions.length)) return { rejection: null };
  let history;
  try { history = await inspectReviewHistory({ root, scope: `plan-${planSetId}` }); } catch { return { rejection: null }; }
  if (history.next_admission_requires_resolution) return { rejection: null };
  const remaining = history.budget?.remaining;
  const message = `A plan review can still begin (${remaining === null || remaining === undefined ? 'unlimited' : remaining} review rounds remain), so ${raw.status === 'failed' ? 'failed' : 'PLAN_REVISION_REQUIRED'} is not accepted yet.`;
  const work = openPlanWorkText(await openPlanWork({ root, planSetId, executionId: input.execution_id ?? null }));
  const instruction = work ? `${INSTRUCTION}\n\nOpen now:\n${work}` : INSTRUCTION;
  return { rejection: { gate: 'plan_review_still_available', errors: [{ code: 'PLAN_REVIEW_STILL_AVAILABLE', message, path: '$', rule: `PLAN_REVIEW_STILL_AVAILABLE: ${message} ${instruction}` }], instruction } };
}
