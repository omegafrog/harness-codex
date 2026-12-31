import { CONVERSATION_ID, conversationState, startedAgents, transcriptRows } from './antigravity-transcripts.mjs';

const stopped = (reason) => new Error(`Running stage cannot be verified stopped: ${reason}`);

export const callerSessionId = (_root, env) => env.ANTIGRAVITY_CONVERSATION_ID || null;
export const missingSession = 'this command needs the id of the current Antigravity conversation (ANTIGRAVITY_CONVERSATION_ID), which is not set';
export const isWorkerConversation = async ({ sessionId, env = process.env }) =>
  sessionId === env.ANTIGRAVITY_CONVERSATION_ID && Boolean(env.ANTIGRAVITY_ROOT_CONVERSATION_ID) && env.ANTIGRAVITY_ROOT_CONVERSATION_ID !== sessionId;

// The runner names a worker /root/<task>; its first command carries that name, so the conversation that was started with it is the worker.
const names = (prompt, agentId) => prompt.split(/\s+/).includes(agentId);
export async function workerConversation({ parents, entry, agentId = entry.native_agent_id }) {
  if (!agentId) return null;
  for (const parent of new Set(parents.filter((id) => CONVERSATION_ID.test(id || '')))) {
    const agents = startedAgents(await transcriptRows(parent) ?? []).filter((agent) => names(agent.prompt, agentId) && agent.prompt.includes(`harness-execution: ${entry.execution_id}`));
    if (agents.length) return agents.at(-1).id;
  }
  return null;
}
// A worker that ran into a limit leaves nothing in its own transcript; only the conversation that started it is told.
async function workerState(id, parents) {
  const found = await conversationState(id);
  if (found.status !== 'running') return found;
  const last = Date.parse(found.rows.at(-1).created_at);
  for (const parent of new Set(parents.filter((item) => CONVERSATION_ID.test(item || '')))) {
    for (const row of await transcriptRows(parent) ?? []) {
      if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM' || !(Date.parse(row.created_at) >= last)) continue;
      const notice = /sender=system \S+ content=The subagent [^\n]*? with id "([0-9a-f-]{36})" encountered an error and has either stopped or failed to start execution: ([^\n]*)/.exec(row.content ?? '');
      if (notice?.[1] === id) return { ...found, status: 'failed', error: notice[2].slice(0, 400) };
    }
  }
  return found;
}
const parentsOf = (state, entry) => [entry.native_agent_session_id, state.orchestrator_session_id, ...(state.previous_orchestrator_session_ids || [])];

export async function verifyClaimedWorker({ state, entry, agentId, env = process.env }) {
  if (env.ANTIGRAVITY_ROOT_CONVERSATION_ID !== state.orchestrator_session_id) return false;
  return await workerConversation({ parents: [state.orchestrator_session_id], entry, agentId }) === env.ANTIGRAVITY_CONVERSATION_ID;
}

export async function failedWorker({ state, entry }) {
  const id = await workerConversation({ parents: parentsOf(state, entry), entry });
  if (!id) return null;
  const found = await workerState(id, parentsOf(state, entry));
  if (found.status === 'failed') return { reason: `Worker failed: ${found.error}` };
  // A worker submits with its own command, so one whose turn is over while the stage still runs has not submitted.
  return found.status === 'completed' ? { reason: 'Worker ended without recording a result', turn_ended: true, last_message: found.output } : null;
}

export async function workerEndedOutcome({ parentSessionId, entry }) {
  const id = await workerConversation({ parents: [parentSessionId], entry });
  const found = id && await workerState(id, [parentSessionId]);
  return found?.status === 'failed' ? { status: 'failed', reason: found.error, error: found.error } : null;
}

export async function verifyPreviousRunEnded({ state, entry }) {
  const id = await workerConversation({ parents: parentsOf(state, entry), entry });
  if (!id) throw stopped('the worker conversation was not found');
  const found = await workerState(id, parentsOf(state, entry));
  if (found.status !== 'completed' && found.status !== 'failed') throw stopped('the worker is still running; stop it with manage_subagents first');
  return { reason: `the worker conversation ${found.status}; its transcript was read` };
}
