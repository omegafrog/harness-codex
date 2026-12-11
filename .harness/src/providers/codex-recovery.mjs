import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { findCodexChildByToken, readNativeCodexOutcome, readRolloutMetadata, readTranscriptEntries, resolveNativeCodexThread } from '../workflow/native-context.mjs';
import { transcriptInUse } from '../workflow/requirements-restart.mjs';
import { workerTranscriptQuiet } from '../workflow/stage-worker-policy.mjs';
import { findRollout } from './codex-rollouts.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stopped = (reason) => new Error(`Running stage cannot be verified stopped: ${reason}`);
const sessionsDirectory = () => join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions');

export const callerSessionId = (_root, env) => env.CODEX_THREAD_ID || null;
export const missingSession = 'this command needs the id of the current Codex conversation (CODEX_THREAD_ID), which is not set';
export const reboundSessionFields = (sessionId) => ({ codex_session_id: sessionId });

export async function workerEndedOutcome({ root, parentSessionId, entry }) {
  const outcome = entry.native_agent_id ? await readNativeCodexOutcome({ root, parentSessionId, stage: entry }).catch(() => null) : null;
  if (!outcome) return null;
  if (outcome.status === 'completed') return { status: 'completed' };
  if (outcome.status !== 'interrupted' && outcome.status !== 'failed') return null;
  return { status: outcome.status, reason: outcome.error || 'Native agent was interrupted by the host', error: outcome.error || null };
}

export async function verifyPreviousRunEnded({ root, state, entry, selfOwned, hasRejectedOutput }) {
  const parent = state.orchestrator_session_id;
  if (!UUID.test(parent || '')) throw stopped('the recorded orchestrator conversation has no Codex session id');
  const found = await findRollout(sessionsDirectory(), parent);
  if (!found) throw stopped('the orchestrator transcript was not found');
  const path = await realpath(found);
  const metadata = await readRolloutMetadata(path);
  const workspace = await realpath(root);
  if (metadata?.id !== parent) throw stopped('the orchestrator transcript does not belong to this worktree');
  const { entries } = await readTranscriptEntries(path);
  const claimedAt = Date.parse(entry.started_at || '');
  const hasWorktreeTurn = Number.isFinite(claimedAt) && entries.some((item) => item.type === 'turn_context' && item.payload?.cwd === workspace && Number.isFinite(Date.parse(item.timestamp)) && Date.parse(item.timestamp) <= claimedAt);
  if (metadata.cwd !== workspace && !hasWorktreeTurn) throw stopped('the orchestrator transcript does not belong to this worktree');
  // The calling conversation keeps its own transcript open; for its own stage only the worker's end is evidence.
  const parentOpen = selfOwned ? false : await transcriptInUse(path);
  if (selfOwned && !entry.native_agent_id) throw stopped('this conversation started the stage and its worker was never bound');
  if (!entry.native_agent_id) {
    if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
    if (!Number.isFinite(claimedAt) || entries.some((item) => item.type === 'event_msg' && item.payload?.item?.type === 'SubAgentActivity' && item.payload.item.kind === 'started' && Number.isFinite(Date.parse(item.timestamp)) && Date.parse(item.timestamp) >= claimedAt)) throw stopped('a subagent started after the claim and was never bound; bind it or inspect it before discarding');
    return { reason: 'the orchestrator conversation that started it is closed and no subagent started after the claim' };
  }
  const thread = await resolveNativeCodexThread({ root, parentSessionId: parent, stage: entry });
  const agentPath = thread ? await findRollout(sessionsDirectory(), thread) : null;
  if (!agentPath) {
    if (selfOwned) throw stopped('this conversation started the stage and its worker end is not confirmed');
    if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
    if (entries.some((item) => item.type === 'event_msg' && item.payload?.item?.type === 'SubAgentActivity' && item.payload.item.kind === 'started' && Number.isFinite(Date.parse(item.timestamp)) && Date.parse(item.timestamp) >= claimedAt)) throw stopped('a subagent started after the claim but its bound transcript cannot be found');
    return { reason: 'the orchestrator conversation that started it is closed and no subagent started after the claim' };
  }
  const agentTranscript = await realpath(agentPath);
  const agentMetadata = await readRolloutMetadata(agentTranscript);
  const spawn = agentMetadata?.source?.subagent?.thread_spawn;
  const expectedAgentPath = entry.native_agent_id.startsWith('/') ? entry.native_agent_id : `/root/${entry.native_agent_id}`;
  if (agentMetadata?.id !== thread || agentMetadata.cwd !== workspace || agentMetadata.parent_thread_id !== parent || spawn?.parent_thread_id !== parent || spawn.depth !== 1 || spawn.agent_path !== expectedAgentPath) throw stopped('the bound native agent transcript does not match this stage');
  const outcome = await readNativeCodexOutcome({ root, parentSessionId: parent, stage: entry });
  if (outcome?.status === 'completed' && await hasRejectedOutput()) {
    if (parentOpen || await transcriptInUse(agentTranscript)) throw stopped('the rejected worker or its orchestrator session is still open');
    return { rejectedOutput: true };
  }
  // A terminal worker outcome proves this execution stopped even if the host keeps
  // transcripts open. A completed output must still be finished, never discarded.
  if (outcome?.status === 'interrupted' || outcome?.status === 'failed') return { reason: `native agent ${outcome.status}; its terminal outcome was verified` };
  if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
  if (await transcriptInUse(agentTranscript)) throw stopped('the native agent transcript is still open; its agent may still be running');
  if (selfOwned) throw stopped('this conversation started the stage and its worker end is not confirmed');
  return { reason: 'no process holds the orchestrator or agent transcript' };
}

export async function verifyClaimedWorker({ root, state, entry, agentId }) {
  const parentSessionId = state.orchestrator_session_id;
  const thread = await resolveNativeCodexThread({ root, parentSessionId, stage: { ...entry, attempts: [], native_agent_id: agentId } });
  const path = thread && await findRollout(sessionsDirectory(), thread);
  if (!path) return false;
  const metadata = await readRolloutMetadata(path);
  const spawn = metadata?.source?.subagent?.thread_spawn;
  return metadata?.id === thread && metadata.cwd === await realpath(root) &&
    metadata.parent_thread_id === parentSessionId && spawn?.parent_thread_id === parentSessionId &&
    spawn.depth === 1 && spawn.agent_path === agentId && Date.parse(metadata.timestamp) >= Date.parse(entry.started_at);
}

export async function findUnboundWorker({ root, state, entry }) {
  return findCodexChildByToken({ root,
    parentSessionIds: [state.orchestrator_session_id, ...(state.previous_orchestrator_session_ids || [])],
    since: entry.started_at, token: `harness-execution: ${entry.execution_id}`,
    assignmentPath: join(root, '.io', 'runtime', 'executions', entry.execution_id, 'assignment.md') });
}

export async function failedWorker({ root, state, entry }) {
  const parents = new Set([entry.native_agent_session_id, state.orchestrator_session_id,
    ...(state.previous_orchestrator_session_ids || [])].filter(Boolean));
  for (const parentSessionId of parents) {
    const target = { root, parentSessionId, stage: entry };
    const thread = await resolveNativeCodexThread(target).catch(() => null);
    if (!thread) continue;
    const outcome = await readNativeCodexOutcome(target, thread).catch(() => null);
    if (outcome?.status === 'failed' || outcome?.status === 'interrupted') {
      return { reason: `Worker ${outcome.status}: ${outcome.error || 'no result'}` };
    }
    if (outcome?.status === 'completed') return { reason: 'Worker ended without recording a result' };
    const path = await findRollout(sessionsDirectory(), thread).catch(() => null);
    if (!path || !workerTranscriptQuiet(path)) continue;
    const parentPath = await findRollout(sessionsDirectory(), parentSessionId).catch(() => null);
    if (parentPath && !await transcriptInUse(await realpath(parentPath)) &&
        !await transcriptInUse(await realpath(path))) {
      return { reason: 'The verified worker and its parent closed without submitting a result' };
    }
  }
  return null;
}
