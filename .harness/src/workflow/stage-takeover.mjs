import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseWorktreeRecord } from './worktrees.mjs';
import { readNativeCodexOutcome, readRolloutMetadata, readTranscriptEntries, resolveNativeCodexThread } from './native-context.mjs';
import { transcriptInUse } from './requirements-restart.mjs';
import { bindOrchestratorSession, claudeHostState, currentClaudeSession, refreshWorkflowProgress } from './startup-state.mjs';
import { runtimeAgentProvider } from './agent-config.mjs';
import { workerEndedOutcome } from './worker-outcome.mjs';
import { stageExecutionPaths } from './session-output.mjs';
import { nativeCommand } from './stage-cli.mjs';
import { readExecutionInput } from './stage-runtime.mjs';
import { isStageDocumentTarget } from './stage-documents.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (reason) => new Error(`Takeover refused: ${reason}`);
const stopped = (reason) => new Error(`Running stage cannot be verified stopped: ${reason}`);
// A 0-byte output.json is what a killed host leaves; it holds nothing `finish` could record.
const hasContent = (file) => existsSync(file) && statSync(file).size > 0;
const sessionsDirectory = () => join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions');
const REJECTED_OUTPUT = 'the completed worker stopped and its latest output was rejected by the completion gate';

async function checkSubmittedOutput(root, entry) {
  const paths = stageExecutionPaths(root, entry.execution_id, { create: false });
  if (!hasContent(paths.files.raw)) return false;
  let feedback;
  try { feedback = JSON.parse(await readFile(paths.files.feedback, 'utf8')); } catch { /* no valid persisted rejection */ }
  if (Array.isArray(feedback?.gate_rejections) && feedback.gate_rejections.length > 0 && statSync(paths.files.feedback).mtimeMs >= statSync(paths.files.raw).mtimeMs) return true;
  throw refuse(`its native agent already completed and wrote its output; record it with ${nativeCommand('finish', entry.execution_id)}`);
}

// A native stage runs as a subagent inside its orchestrator. Another conversation may continue it only when the old
// run provably ended: Codex uses transcript ownership/liveness; Claude uses claimed host identity or a terminal worker
// API error. In either case no output may remain that `finish` could record. Returns what was verified.
export async function verifyPreviousRunEnded({ root, session, state, entry, stageId, callerSessionId, selfOwned = false }) {
  if (state.orchestrator_provider === 'claude-code') {
    const parent = state.orchestrator_session_id;
    const host = await claudeHostState(entry.claude_host, parent);
    const ended = await workerEndedOutcome({ root, provider: 'claude-code', parentSessionId: parent, stageId, entry, currentSessionId: callerSessionId });
    if (host === 'running' && !ended) throw stopped('the Claude Code process that started this stage is still running; close it first');
    if (host !== 'stopped' && !ended) throw stopped('no recorded Claude Code process exit or terminal worker API error could be verified');
    if (await checkSubmittedOutput(root, entry)) return REJECTED_OUTPUT;
    return ended ? `the Claude Code worker ended on an API error (${ended.error || ended.reason})` : 'the Claude Code process that started this stage exited or its host rebooted';
  }
  const parent = state.orchestrator_session_id;
  if (!UUID.test(parent || '')) throw stopped('the recorded orchestrator conversation has no Codex session id');
  const { findRollout } = await import('../../../.codex/harness/providers/codex.mjs');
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
    return 'the orchestrator conversation that started it is closed and no subagent started after the claim';
  }
  const thread = await resolveNativeCodexThread({ root, parentSessionId: parent, stage: entry });
  const agentPath = thread ? await findRollout(sessionsDirectory(), thread) : null;
  if (!agentPath) {
    if (selfOwned) throw stopped('this conversation started the stage and its worker end is not confirmed');
    if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
    if (entries.some((item) => item.type === 'event_msg' && item.payload?.item?.type === 'SubAgentActivity' && item.payload.item.kind === 'started' && Number.isFinite(Date.parse(item.timestamp)) && Date.parse(item.timestamp) >= claimedAt)) throw stopped('a subagent started after the claim but its bound transcript cannot be found');
    return 'the orchestrator conversation that started it is closed and no subagent started after the claim';
  }
  const agentTranscript = await realpath(agentPath);
  const agentMetadata = await readRolloutMetadata(agentTranscript);
  const spawn = agentMetadata?.source?.subagent?.thread_spawn;
  const expectedAgentPath = entry.native_agent_id.startsWith('/') ? entry.native_agent_id : `/root/${entry.native_agent_id}`;
  if (agentMetadata?.id !== thread || agentMetadata.cwd !== workspace || agentMetadata.parent_thread_id !== parent || spawn?.parent_thread_id !== parent || spawn.depth !== 1 || spawn.agent_path !== expectedAgentPath) throw stopped('the bound native agent transcript does not match this stage');
  const outcome = await readNativeCodexOutcome({ root, parentSessionId: parent, stage: entry });
  if (outcome?.status === 'completed' && await checkSubmittedOutput(root, entry)) {
    if (parentOpen || await transcriptInUse(agentTranscript)) throw stopped('the rejected worker or its orchestrator session is still open');
    return REJECTED_OUTPUT;
  }
  // A terminal worker outcome proves this execution stopped even if the host keeps
  // transcripts open. A completed output must still be finished, never discarded.
  if (outcome?.status === 'interrupted' || outcome?.status === 'failed') return `native agent ${outcome.status}; its terminal outcome was verified`;
  if (parentOpen) throw stopped('the orchestrator Codex session is still open; close it first');
  if (await transcriptInUse(agentTranscript)) throw stopped('the native agent transcript is still open; its agent may still be running');
  if (selfOwned) throw stopped('this conversation started the stage and its worker end is not confirmed');
  return `no process holds the orchestrator${agentPath ? ' or agent' : ''} transcript`;
}

// The ticket the interrupted run was building, from its recorded input. A 0-byte input (killed host) records none.
const planOf = async (root, executionId) => {
  const plan = (await readExecutionInput({ root, execution_id: executionId }).catch(() => null))?.context?.plan_id;
  return plan ? { plan_id: plan } : {};
};

// The calling conversation: the Codex thread (CODEX_THREAD_ID) or the Claude Code session the command runs in.
export async function callerIdentity(root, env = process.env) {
  const provider = runtimeAgentProvider(env);
  if (provider === 'codex') return { provider, sessionId: env.CODEX_THREAD_ID || null };
  if (provider === 'claude-code') return { provider, sessionId: await currentClaudeSession(root) };
  return { provider: provider || null, sessionId: null };
}

// Moves a stage that a closed conversation left `running` to `failed` (interrupted, nothing recorded as its result)
// and makes the calling conversation (Codex or Claude Code) the workflow's orchestrator, so the same stage can be launched again with a fresh
// execution (`--feedback` resume: the previous input and answers are kept). Project files are never touched, so the
// project tree must be clean; the old state is archived like a restart. Repeating the command for a stage this
// conversation already took over changes nothing.
export async function takeOverInterruptedStage({ root, session, stageId, provider: requestedProvider = null, sessionId: requestedSession = null }) {
  const { provider, sessionId } = requestedProvider && requestedSession ? { provider: requestedProvider, sessionId: requestedSession } : await callerIdentity(root);
  if (!['codex', 'claude-code'].includes(provider)) throw refuse('this command could not identify the calling conversation: no Codex conversation (CODEX_THREAD_ID is not set) and no Claude Code session was detected');
  if (!UUID.test(sessionId || '')) throw refuse(provider === 'codex' ? 'this command needs the id of the current Codex conversation (CODEX_THREAD_ID), which is not set' : 'this command needs the id of the current Claude Code session, which was not found for this worktree');
  const statePath = join(session, 'runtime/orchestrator/state.json');
  const lock = join(session, 'runtime/orchestrator/.state.lock');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  await mkdir(lock);
  let archive, original, originalRecord;
  try {
    original = await readFile(statePath, 'utf8');
    const state = JSON.parse(original);
    originalRecord = await readFile(join(session, 'worktree.json'), 'utf8');
    const record = parseWorktreeRecord(originalRecord);
    if (record.state !== 'active' || record.workspace !== root || record.session_directory !== session) throw new Error('Invalid active worktree');
    if (state.schema_version !== 1) throw new Error('Invalid workflow state schema');
    const entry = state.stages?.[stageId];
    if (!entry) throw refuse(`${stageId} is not recorded in the workflow state`);
    if (state.current_stage === stageId && entry.status === 'failed' && entry.taken_over?.session_id === sessionId && (entry.taken_over.provider || 'codex') === provider && entry.taken_over.execution_id === entry.execution_id && entry.native_finished === true) {
      return { status: 'ready', already_taken_over: true, stage_id: stageId, execution_id: entry.execution_id, ...await planOf(root, entry.execution_id), previous_session_id: entry.taken_over.from_session_id, verified: entry.taken_over.verified, backup: entry.taken_over.backup, ...(entry.taken_over.verified.includes('rejected by the completion gate') ? { rejected_feedback_path: stageExecutionPaths(root, entry.execution_id, { create: false }).files.feedback } : {}) };
    }
    if (!['codex', 'claude-code'].includes(state.orchestrator_provider)) throw refuse('only a stage started by a Codex or Claude Code conversation can be taken over by another conversation');
    if (state.current_stage !== stageId || entry.status !== 'running' || !entry.native_managed || entry.result_ref) throw refuse(`${stageId} must be the current native stage and be running without a result (it is ${entry.status})`);
    if (Object.entries(state.stages).some(([id, item]) => id !== stageId && item?.status === 'running')) throw refuse('another stage is running');
    // This conversation may take over its own stage only when its worker is confirmed ended (checked below).
    const selfOwned = state.orchestrator_session_id === sessionId;
    const previousSession = state.orchestrator_session_id;
    const verified = await verifyPreviousRunEnded({ root, session, state, entry, stageId, callerSessionId: sessionId, selfOwned });
    const dirty = git('status', '--porcelain', '--untracked-files=all').trim();
    if (dirty) {
      const lines = dirty.split('\n');
      const planSetId = (await readExecutionInput({ root, execution_id: entry.execution_id }).catch(() => null))?.context?.plan_set_id || null;
      const changes = lines.map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
      if (!changes.every((change) => isStageDocumentTarget(stageId, planSetId, change.path))) {
        throw refuse(`the project worktree has uncommitted changes that the interrupted stage may have left (${lines.slice(0, 8).join('; ')}${lines.length > 8 ? `; and ${lines.length - 8} more` : ''})`);
      }
      // Only stage-owned documents are dirty: keep a patch and copies of new files in the archive, then restore them.
      archive = join(session, 'runtime/restarts', `takeover-${randomUUID()}`);
      await mkdir(archive, { recursive: true, mode: 0o700 });
      await writeFile(join(archive, 'worktree.patch'), git('diff', '--binary', 'HEAD', '--'), { flag: 'wx', mode: 0o600 });
      const tracked = changes.filter((change) => change.status !== '??').map((change) => change.path);
      for (const change of changes.filter((item) => item.status === '??')) {
        await mkdir(join(archive, 'untracked', dirname(change.path)), { recursive: true, mode: 0o700 });
        await cp(join(root, change.path), join(archive, 'untracked', change.path));
        await rm(join(root, change.path));
      }
      if (tracked.length) git('checkout', 'HEAD', '--', ...tracked);
    }
    const now = new Date().toISOString();
    archive = archive || join(session, 'runtime/restarts', `takeover-${randomUUID()}`);
    await mkdir(archive, { recursive: true, mode: 0o700 });
    await writeFile(join(archive, 'state.json'), original, { flag: 'wx', mode: 0o600 });
    await writeFile(join(archive, 'worktree.json'), originalRecord, { flag: 'wx', mode: 0o600 });
    await writeFile(join(archive, 'takeover.json'), JSON.stringify({ stage: stageId, execution_id: entry.execution_id, status: entry.status, from_session_id: previousSession, session_id: sessionId, provider, verified, head: git('rev-parse', 'HEAD').trim(), at: now }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await bindOrchestratorSession({ root, provider, sessionId });
    state.stages = {
      ...state.stages,
      [stageId]: { ...entry, status: 'failed', code: 'EXECUTION_ERROR', reason: `Interrupted: the conversation that started this stage ended before it recorded a result (${verified}); ${provider} conversation ${sessionId} took it over`, updated_at: now, finished_at: now, native_finished: true, taken_over: { at: now, from_session_id: previousSession, session_id: sessionId, provider, execution_id: entry.execution_id, verified, backup: archive } },
    };
    state.status = 'failed';
    state.orchestrator_session_id = sessionId;
    state.orchestrator_provider = provider;
    state.updated_at = now;
    const temporary = `${statePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, statePath);
    await refreshWorkflowProgress({ matching_workflow_count: 1, matching_workflows: [{ session_directory: session }], issues: [] }, 'StageTakeover');
    return { status: 'ready', stage_id: stageId, execution_id: entry.execution_id, ...await planOf(root, entry.execution_id), previous_session_id: previousSession, verified, backup: archive, ...(verified.includes('rejected by the completion gate') ? { rejected_feedback_path: stageExecutionPaths(root, entry.execution_id, { create: false }).files.feedback } : {}) };
  } catch (error) {
    if (archive) {
      await writeFile(statePath, original);
      await writeFile(join(session, 'worktree.json'), originalRecord);
    }
    throw error;
  } finally { await rm(lock, { recursive: true }); }
}
