import { COMPLETION_FAILED, runLastTicketCompletion } from './last-ticket-completion.mjs';

// next()'s step for the approved last ticket: a failed check stays asked (not rerun) until a reply clears the pending ask.
export async function completeLastTicket({ root, state, pending, ask, recover, resolveCommandContext, deps }) {
  if (pending?.code === COMPLETION_FAILED && pending.stage_id === 'tactical-code') return ask(pending);
  let planSetId = null;
  try { planSetId = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
  const out = await runLastTicketCompletion({ root, state, planSetId, deps });
  if (!out) return null;
  if (out.kind === 'ask') { const { kind, ...pendingAsk } = out; return ask(pendingAsk); }
  if (out.kind === 'recover') return recover(out.code, out.why, out.next);
  return out;
}
