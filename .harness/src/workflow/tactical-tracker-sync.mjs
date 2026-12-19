// The runner, not the tactical-code worker, owns the tracker lifecycle status of the tickets it assigns.
// Both functions are advisory: they never throw, and report only what failed or could not be verified.
import { readPlanSetTicketStatuses, syncTrackerStatus } from '../tracker/lifecycle.mjs';

const isLocalRef = (ref) => /^docs\/plans\//.test(ref);

async function syncAll({ root, planSetId, planIds, status, run, skipCompleted, localRefs }) {
  const problems = [], synced = [];
  let tickets = [];
  try { tickets = await readPlanSetTicketStatuses({ workspace_root: root, plan_set_id: planSetId, plan_ids: planIds, ...(run ? { run } : {}) }); }
  catch (error) { return { problems: planIds.map((plan_id) => ({ plan_id, ticket_ref: null, status, reason: `read_failed: ${error.message}` })), synced };
  }
  for (const ticket of tickets) {
    const ref = ticket.ticket_ref;
    if (!ref) { problems.push({ plan_id: ticket.plan_id, ticket_ref: null, status, reason: 'no_ticket_ref' }); continue; }
    if (isLocalRef(ref) !== localRefs) continue;
    if (skipCompleted && ticket.status === 'completed') continue;
    try {
      const result = await syncTrackerStatus({ workspace_root: root, ticket_ref: ref, status, ...(run ? { run } : {}) });
      if (result.status === 'pass') synced.push({ plan_id: ticket.plan_id, ticket_ref: ref });
      else problems.push({ plan_id: ticket.plan_id, ticket_ref: ref, status, reason: result.reason || result.status });
    } catch (error) { problems.push({ plan_id: ticket.plan_id, ticket_ref: ref, status, reason: error.message }); }
  }
  return { problems, synced };
}

// Dispatch. local-markdown tickets are skipped: the sync would dirty the root worktree's ticket file, which the workspace
// preflight and the batch ticket worktrees must not see; the ticket is marked completed in the stage commit instead.
export const syncTicketsInProgress = ({ root, planSetId, planIds, run }) =>
  syncAll({ root, planSetId, planIds, status: 'in-progress', run, skipCompleted: true, localRefs: false }).then((r) => r.problems).catch((error) => [{ reason: error.message }]);

// Finish. local-markdown: call before the commit; the returned `paths` are the rewritten ticket files for that commit.
export async function syncTicketsCompleted({ root, planSetId, planIds, local, run }) {
  try {
    const r = await syncAll({ root, planSetId, planIds, status: 'completed', run, skipCompleted: false, localRefs: local });
    return { problems: r.problems, paths: local ? r.synced.map((s) => s.ticket_ref) : [] };
  } catch (error) { return { problems: [{ reason: error.message }], paths: [] }; }
}
