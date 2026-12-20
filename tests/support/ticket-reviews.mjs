import { planReviewExecutionId, snapshotPlanSet, updatePlanReview } from '../../.harness/src/workflow/plan-review.mjs';
import { recordPlanTicketReview, requiresTicketReviews, ticketInputs } from '../../.harness/src/workflow/plan-ticket-review.mjs';

// Marks every ticket of the plan set as reviewed (pass) for its current inputs, then begins the plan review.
export async function seedTicketReviews(root, planSetId) {
  try {
    const snapshot = await snapshotPlanSet({ root, planSetId, executionId: await planReviewExecutionId(root) });
    if (requiresTicketReviews(snapshot)) {
      const tickets = snapshot.plans.map((plan) => plan.id);
      const start = { tickets, ticket_inputs: Object.fromEntries(tickets.map((id) => [id, ticketInputs(snapshot, id)])) };
      await recordPlanTicketReview({ root, planSetId, executionId: 'seed', start, resultText: '{"verdict":"pass","findings":[]}', agentId: 'seed' });
    }
  } catch { /* the begin reports the real problem */ }
}

export async function beginWithTicketReviews(root, planSetId) {
  await seedTicketReviews(root, planSetId);
  return updatePlanReview({ root, planSetId, action: 'begin' });
}
