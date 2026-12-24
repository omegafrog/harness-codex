import { deadWorkerOfStage, readRecords, transcriptApiError, workerTranscriptPath, writeRecord } from '../workflow/claude-stage-dispatch.mjs';
import { workerTranscriptQuiet } from '../workflow/stage-worker-policy.mjs';
import { claudeHostState, currentClaudeSession } from '../workflow/startup-state.mjs';

const stopped = (reason) => new Error(`Running stage cannot be verified stopped: ${reason}`);

export const callerSessionId = currentClaudeSession;
export const missingSession = 'this command needs the id of the current Claude Code session, which was not found for this worktree';

export function workerEndedOutcome({ root, parentSessionId, stageId, entry, currentSessionId }) {
  const dead = deadWorkerOfStage({ root, state: { stages: { [stageId]: entry } }, stage: stageId, parentSessionId, currentSessionId });
  return dead ? { status: 'interrupted', reason: dead.reason, error: dead.message } : null;
}

export async function verifyPreviousRunEnded({ root, state, entry, stageId, callerSessionId, hasRejectedOutput }) {
  const parent = state.orchestrator_session_id;
  const host = await claudeHostState(entry.claude_host, parent);
  const ended = await workerEndedOutcome({ root, parentSessionId: parent, stageId, entry, currentSessionId: callerSessionId });
  if (host === 'running' && !ended) throw stopped('the Claude Code process that started this stage is still running; close it first');
  if (host !== 'stopped' && !ended) throw stopped('no recorded Claude Code process exit or terminal worker API error could be verified');
  if (await hasRejectedOutput()) return { rejectedOutput: true };
  return { reason: ended ? `the Claude Code worker ended on an API error (${ended.error || ended.reason})` : 'the Claude Code process that started this stage exited or its host rebooted' };
}

export function canCancelUnclaimed({ root, entry }) {
  return !entry.claude_host && !readRecords(root).some((record) => record.execution_id === entry.execution_id);
}

export function failedWorker({ root, entry }) {
  const records = readRecords(root);
  const record = records.find((item) => item.execution_id === entry.execution_id && item.status === 'bound' && item.agent_id === entry.native_agent_id);
  if (!record) {
    // The worker's final result was refused and not repairable: the dispatch record is failed while the stage still runs.
    const returned = records.find((item) => item.execution_id === entry.execution_id && item.status === 'failed' && item.agent_id === entry.native_agent_id);
    const refusal = returned?.envelope && (returned.envelope.errors_text || returned.envelope.error || returned.envelope.next);
    return returned ? { reason: 'Worker returned a result Harness could not accept', rejected_result: { errors: refusal || null }, recordFailure: async () => {} } : null;
  }
  const path = workerTranscriptPath({ root, sessionId: record.session_id, agentId: record.agent_id });
  const error = path && transcriptApiError(path);
  const quiet = path && workerTranscriptQuiet(path);
  const recordFailure = () => writeRecord(root, { ...record, status: 'failed' });
  if (error && quiet) return { reason: `Worker ended on an API error: ${String(error.message).slice(0, 300)}`, recordFailure };
  if (quiet) return { reason: 'Worker went silent without recording a result', recordFailure };
  if (record.agent_returned_at) return { reason: 'Worker ended without recording a result', recordFailure };
  return null;
}

// A worker paused on a usage limit: flips its dispatch record back to bound so the same worker continues and its stop is recorded normally.
export async function resumePausedWorker({ root, entry, stageId = null, parentSessionId = null, currentSessionId = null }) {
  const record = readRecords(root).find((item) => item.execution_id === entry.execution_id && item.status === 'paused_limit' && item.agent_id);
  if (!record) {
    // A worker whose hooks did not run before the limit: its bound record and transcript still show the usage limit, so it is continued, not failed.
    const dead = stageId && deadWorkerOfStage({ root, state: { stages: { [stageId]: entry } }, stage: stageId, parentSessionId, currentSessionId });
    return dead?.usage_limit ? { agent_id: dead.record.agent_id } : null;
  }
  const { envelope: _envelope, agent_returned_at: _returned, ...rest } = record;
  await writeRecord(root, { ...rest, status: 'bound', resumed_at: new Date().toISOString() });
  return { agent_id: record.agent_id };
}
