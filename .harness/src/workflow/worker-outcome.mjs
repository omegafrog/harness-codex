import { deadWorkerOfStage } from './claude-stage-dispatch.mjs';
import { runtimeAgentProvider } from './agent-config.mjs';
import { readNativeCodexOutcome } from './native-context.mjs';
import { currentClaudeSession } from './startup-state.mjs';

// The conversation making this call, in the same terms the workflow records its orchestrator (provider + session id).
export async function callerConversation(root, env = process.env) {
  const provider = runtimeAgentProvider(env);
  if (provider === 'codex') return { provider, sessionId: env.CODEX_THREAD_ID || null };
  if (provider === 'claude-code') return { provider, sessionId: await currentClaudeSession(root) };
  return { provider: provider || null, sessionId: null };
}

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

// Evidence that the worker of a running stage ended without recording a result, or null when it may still be running.
// Codex: the native agent's transcript reports `interrupted` or `failed`. Claude Code: the worker's transcript ends on an API error
// and has been quiet for a while (see deadWorkerOfStage). Both return `{ status, reason }`.
export async function workerEndedOutcome({ root, provider, parentSessionId, stageId, entry, currentSessionId = null }) {
  if (provider === 'codex') {
    const outcome = entry.native_agent_id ? await readNativeCodexOutcome({ root, parentSessionId, stage: entry }) : null;
    if (outcome?.status !== 'interrupted' && outcome?.status !== 'failed') return null;
    return { status: outcome.status, reason: outcome.error || 'Native agent was interrupted by the host', error: outcome.error || null };
  }
  if (provider === 'claude-code') {
    const dead = deadWorkerOfStage({ root, state: { stages: { [stageId]: entry } }, stage: stageId, parentSessionId, currentSessionId });
    return dead ? { status: 'interrupted', reason: dead.reason, error: dead.message } : null;
  }
  return null;
}
