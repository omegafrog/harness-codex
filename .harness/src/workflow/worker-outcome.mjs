import { callerConversation, loadRecoveryPort } from '../providers/workflow-recovery.mjs';
export { callerConversation } from '../providers/workflow-recovery.mjs';

// The orchestrator conversation recorded for a workflow: `{ provider, sessionId }`, or null when none is recorded.
export const orchestratorOf = (context) => (context?.orchestrator_provider && context?.orchestrator_session_id
  ? { provider: context.orchestrator_provider, sessionId: context.orchestrator_session_id }
  : null);

// Whether the calling conversation is the one that orchestrates the workflow, whatever the provider.
export async function isOrchestratorConversation(root, orchestrator, env = process.env) {
  if (!orchestrator?.provider || !orchestrator.sessionId) return false;
  const caller = await callerConversation(root, env);
  return caller.provider === orchestrator.provider && caller.sessionId === orchestrator.sessionId;
}

// Only terminal worker evidence qualifies here. The runner's quiet-worker policy is separate.
export async function workerEndedOutcome({ provider, ...context }) {
  const adapter = provider ? await loadRecoveryPort(provider) : null;
  return await adapter?.workerEndedOutcome(context) ?? null;
}
