import { readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { findCodexChildByToken, readNativeCodexOutcome, readNativeCodexSubmission, readRolloutMetadata, readTranscriptEntries, resolveNativeCodexThread } from '../workflow/native-context.mjs';
import { transcriptHolders, transcriptInUse } from '../workflow/requirements-restart.mjs';
import { workerTranscriptQuiet } from '../workflow/stage-worker-policy.mjs';
import { findRollout } from './codex-rollouts.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stopped = (reason) => new Error(`Running stage cannot be verified stopped: ${reason}`);
const sessionsDirectory = () => join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions');

export const callerSessionId = (_root, env) => env.CODEX_THREAD_ID || null;
export const missingSession = 'this command needs the id of the current Codex conversation (CODEX_THREAD_ID), which is not set';
export const reboundSessionFields = (sessionId) => ({ codex_session_id: sessionId });

// A native child has its own CODEX_THREAD_ID, but is not an orchestrator conversation.
export async function isWorkerConversation({ sessionId }) {
  const path = sessionId && await findRollout(sessionsDirectory(), sessionId);
  if (!path) return false;
  const metadata = await readRolloutMetadata(path);
  return metadata?.id === sessionId && Boolean(metadata?.source?.subagent?.thread_spawn);
}

export async function workerEndedOutcome({ root, parentSessionId, entry }) {
  const outcome = entry.native_agent_id ? await readNativeCodexOutcome({ root, parentSessionId, stage: entry }).catch(() => null) : null;
  if (!outcome) return null;
  if (outcome.status === 'completed') return { status: 'completed', ...(typeof outcome.output === 'string' && outcome.output ? { last_message: outcome.output } : {}) };
  if (outcome.status !== 'interrupted' && outcome.status !== 'failed') return null;
  return { status: outcome.status, reason: outcome.error || 'Native agent was interrupted by the host', error: outcome.error || null };
}

// When the process started, from its age, so a wrong wall clock at boot does not matter. null when unreadable.
async function processStartedAt(pid) {
  try {
    const uptime = Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]);
    const line = await readFile(`/proc/${pid}/stat`, 'utf8');
    const ticks = Number(line.slice(line.lastIndexOf(')') + 2).split(' ')[19]); // field 22, in 1/100 s
    const startedAt = Date.now() - (uptime - ticks / 100) * 1000;
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch { return null; }
}

// A worker runs inside its conversation's Codex process. When that process was killed and the conversation opened again in a
// new one, the worker's transcript never gets an end. It is gone when no process holds its transcript, or when every
// holder started after its last line (a turn in a new process writes a line first). The conversation's own transcript must be
// seen open: otherwise this process cannot see the Codex host at all, and a missing holder proves nothing.
export async function workerHostGone({ parentPath, workerPath, quiet = workerTranscriptQuiet }) {
  try {
    if (!quiet(workerPath) || !await transcriptInUse(parentPath)) return false;
    const lastLineAt = (await stat(workerPath)).mtimeMs;
    for (const pid of await transcriptHolders(workerPath)) {
      const startedAt = await processStartedAt(pid);
      if (startedAt === null || startedAt <= lastLineAt) return false;
    }
    return true;
  } catch { return false; }
}
const HOST_GONE = 'the Codex process that ran the worker is gone and the worker never ran again';

export async function verifyPreviousRunEnded({ root, state, entry, selfOwned, callerSessionId, hasRejectedOutput, transcriptResultRejected }) {
  const parent = entry.native_agent_session_id || state.orchestrator_session_id;
  if (parent !== state.orchestrator_session_id && !(state.previous_orchestrator_session_ids || []).includes(parent)) throw stopped('the worker conversation is not a recorded orchestrator');
  selfOwned = selfOwned && parent === callerSessionId;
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
  const outcome = await readNativeCodexOutcome({ root, parentSessionId: parent, stage: entry }, thread, { emptyFinalMessage: true });
  if (outcome?.status === 'completed' && await hasRejectedOutput()) {
    if (parentOpen || await transcriptInUse(agentTranscript)) throw stopped('the rejected worker or its orchestrator session is still open');
    return { rejectedOutput: true };
  }
  if (outcome?.status === 'completed') {
    const submission = await readNativeCodexSubmission({ root, parentSessionId: parent, stage: entry });
    if (submission.status === 'completed' && await transcriptResultRejected?.(agentTranscript)) return { reason: 'the completed worker\'s transcript result was rejected by receive; its terminal outcome was verified' };
    if (submission.status === 'completed') throw stopped('the completed worker has a result in its transcript; receive it before taking over');
    if (submission.status === 'completed_without_json') return { reason: 'the native agent completed without a result; its terminal outcome was verified' };
    throw stopped('the completed worker submission could not be verified');
  }
  // A terminal worker outcome proves this execution stopped even if the host keeps
  // transcripts open. A completed output must still be finished, never discarded.
  if (outcome?.status === 'interrupted' || outcome?.status === 'failed') return { reason: `native agent ${outcome.status}; its terminal outcome was verified` };
  if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
  if (selfOwned && outcome?.status === 'running' && await workerHostGone({ parentPath: path, workerPath: agentTranscript })) return { reason: HOST_GONE };
  if (await transcriptInUse(agentTranscript)) throw stopped('the native agent transcript is still open; its agent may still be running');
  if (selfOwned) throw stopped('this conversation started the stage and its worker end is not confirmed');
  return { reason: 'no process holds the orchestrator or agent transcript' };
}

// `boundAs`: the id the start hook already bound; the claim holds only when both names mean the same worker.
export async function verifyClaimedWorker({ root, state, entry, agentId, boundAs = null }) {
  const parentSessionId = state.orchestrator_session_id;
  const thread = await resolveNativeCodexThread({ root, parentSessionId, stage: { ...entry, attempts: [], native_agent_id: agentId } });
  const path = thread && await findRollout(sessionsDirectory(), thread);
  if (!path) return false;
  const metadata = await readRolloutMetadata(path);
  const spawn = metadata?.source?.subagent?.thread_spawn;
  return (!boundAs || boundAs === thread) && metadata?.id === thread && metadata.cwd === await realpath(root) &&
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
    const outcome = await readNativeCodexOutcome(target, thread, { emptyFinalMessage: true }).catch(() => null);
    if (outcome?.status === 'failed' || outcome?.status === 'interrupted') {
      return { reason: `Worker ${outcome.status}: ${outcome.error || 'no result'}` };
    }
    if (outcome?.status === 'completed') {
      const submission = await readNativeCodexSubmission(target);
      if (submission.status === 'completed_without_json') {
        // A worker whose only turn is its spawn turn has not been given its assignment yet (followup_task opens a second turn).
        const path = await findRollout(sessionsDirectory(), thread).catch(() => null);
        const { entries } = path ? await readTranscriptEntries(path).catch(() => ({ entries: [] })) : { entries: [] };
        const turns = entries.filter((row) => row.payload?.type === 'task_started').length;
        return { reason: 'Worker ended without recording a result', turn_ended: true, last_message: outcome.output, ...(turns === 1 ? { first_turn: true } : {}) };
      }
      continue;
    }
    if (outcome?.status !== 'running') continue;
    const path = await findRollout(sessionsDirectory(), thread).catch(() => null);
    if (!path || !workerTranscriptQuiet(path)) continue;
    const parentPath = await findRollout(sessionsDirectory(), parentSessionId).catch(() => null);
    if (parentPath && !await transcriptInUse(await realpath(parentPath)) &&
        !await transcriptInUse(await realpath(path))) {
      return { reason: 'The verified worker and its parent closed without submitting a result', abandoned: true };
    }
    if (parentPath && await workerHostGone({ parentPath: await realpath(parentPath), workerPath: await realpath(path) })) return { reason: HOST_GONE, abandoned: true };
  }
  return null;
}

// Did a spawn_agent call fail in this worker's own thread? true/false, or null (unknown) when the transcript cannot be read.
// A successful spawn answers with JSON carrying task_name (current Codex) or agent_id; any other output is the tool's error text.
export async function spawnAgentFailed({ root, state, entry }) {
  try {
    const thread = await resolveNativeCodexThread({ root, parentSessionId: state.orchestrator_session_id, stage: entry });
    const path = thread && await findRollout(sessionsDirectory(), thread);
    if (!path) return null;
    const { entries } = await readTranscriptEntries(path);
    const calls = new Set(entries.filter((row) => row.payload?.type === 'function_call' && row.payload.name === 'spawn_agent').map((row) => row.payload.call_id));
    const failed = (output) => { try { const answer = JSON.parse(output); return typeof answer?.task_name !== 'string' && typeof answer?.agent_id !== 'string'; } catch { return true; } };
    return entries.some((row) => row.payload?.type === 'function_call_output' && calls.has(row.payload.call_id) && failed(row.payload.output));
  } catch { return null; }
}
