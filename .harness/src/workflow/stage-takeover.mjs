import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { acquireStateLock } from './state-lock.mjs';
import { restoreProjectedState, writeProjectedState } from './state-projection.mjs';
import { parseWorktreeRecord } from './worktrees.mjs';
import { bindOrchestratorSession, refreshWorkflowProgress } from './startup-state.mjs';
import { callerConversation, defaultRecoveryProvider, loadRecoveryPort, NO_CALLER, supportsRecovery, UNSUPPORTED_OWNER } from '../providers/workflow-recovery.mjs';
import { stageExecutionPaths } from './session-output.mjs';
import { nativeCommand } from './stage-cli.mjs';
import { readExecutionInput } from './stage-runtime.mjs';
import { isStageDocumentTarget } from './stage-documents.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (reason) => new Error(`Takeover refused: ${reason}`);
// A 0-byte output.json is what a killed host leaves; it holds nothing `finish` could record.
const hasContent = (file) => existsSync(file) && statSync(file).size > 0;
const REJECTED_OUTPUT = 'the completed worker stopped and its latest output was rejected by the completion gate';

async function checkSubmittedOutput(root, entry) {
  const paths = stageExecutionPaths(root, entry.execution_id, { create: false });
  if (!hasContent(paths.files.raw)) return false;
  let feedback;
  try { feedback = JSON.parse(await readFile(paths.files.feedback, 'utf8')); } catch { /* no valid persisted rejection */ }
  if (Array.isArray(feedback?.gate_rejections) && feedback.gate_rejections.length > 0 && statSync(paths.files.feedback).mtimeMs >= statSync(paths.files.raw).mtimeMs) return true;
  throw refuse(`its native agent already completed and wrote its output; record it with ${nativeCommand('finish', entry.execution_id)}`);
}

// Provider evidence establishes liveness. Submitted output and gate feedback remain workflow decisions.
export async function verifyPreviousRunEnded({ root, state, entry, stageId, callerSessionId, selfOwned = false }) {
  const port = await loadRecoveryPort(state.orchestrator_provider);
  const evidence = await port.verifyPreviousRunEnded({
    root, state, entry, stageId, callerSessionId, selfOwned,
    hasRejectedOutput: () => checkSubmittedOutput(root, entry),
    // The runner rejected the result in the ended worker's transcript and the transcript has not changed since.
    transcriptResultRejected: (transcriptPath) => {
      try { return statSync(join(stageExecutionPaths(root, entry.execution_id, { create: false }).directory, 'transcript-result-rejected.json')).mtimeMs >= statSync(transcriptPath).mtimeMs; }
      catch { return false; }
    },
  });
  return evidence.rejectedOutput ? REJECTED_OUTPUT : evidence.reason;
}

// The ticket the interrupted run was building, from its recorded input. A 0-byte input (killed host) records none.
const planOf = async (root, executionId) => {
  const plan = (await readExecutionInput({ root, execution_id: executionId }).catch(() => null))?.context?.plan_id;
  return plan ? { plan_id: plan } : {};
};

export const callerIdentity = callerConversation;

// Moves a stage that a closed conversation left `running` to `failed` (interrupted, nothing recorded as its result)
// and makes the calling conversation (Codex or Claude Code) the workflow's orchestrator, so the same stage can be launched again with a fresh
// execution (`--feedback` resume: the previous input and answers are kept). Project files are never touched, so the
// unrelated project changes are preserved; the old state is archived like a restart. Repeating the command for a stage this
// conversation already took over changes nothing.
export async function takeOverInterruptedStage({ root, session, stageId, cancelExecutionId = null, provider: requestedProvider = null, sessionId: requestedSession = null }) {
  const { provider, sessionId } = requestedProvider && requestedSession ? { provider: requestedProvider, sessionId: requestedSession } : await callerIdentity(root);
  if (!supportsRecovery(provider)) throw refuse(NO_CALLER);
  const callerPort = await loadRecoveryPort(provider);
  if (!UUID.test(sessionId || '')) throw refuse(callerPort.missingSession);
  const statePath = join(session, 'runtime/orchestrator/state.json');
  const lock = join(session, 'runtime/orchestrator/.state.lock');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const releaseLock = await acquireStateLock(lock);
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
    if (state.current_stage === stageId && entry.status === 'failed' && entry.taken_over?.session_id === sessionId && (entry.taken_over.provider || defaultRecoveryProvider) === provider && entry.taken_over.execution_id === entry.execution_id && entry.native_finished === true) {
      return { status: 'ready', already_taken_over: true, stage_id: stageId, execution_id: entry.execution_id, ...await planOf(root, entry.execution_id), previous_session_id: entry.taken_over.from_session_id, verified: entry.taken_over.verified, backup: entry.taken_over.backup, ...(entry.taken_over.verified.includes('rejected by the completion gate') ? { rejected_feedback_path: stageExecutionPaths(root, entry.execution_id, { create: false }).files.feedback } : {}) };
    }
    if (!supportsRecovery(state.orchestrator_provider)) throw refuse(UNSUPPORTED_OWNER);
    if (state.current_stage !== stageId || entry.status !== 'running' || !entry.native_managed || entry.result_ref) throw refuse(`${stageId} must be the current native stage and be running without a result (it is ${entry.status})`);
    if (Object.entries(state.stages).some(([id, item]) => id !== stageId && item?.status === 'running')) throw refuse('another stage is running');
    // This conversation may take over its own stage only when its worker is confirmed ended (checked below).
    const selfOwned = state.orchestrator_provider === provider && state.orchestrator_session_id === sessionId;
    const previousSession = state.orchestrator_session_id;
    let verified;
    if (cancelExecutionId) {
      const port = await loadRecoveryPort(state.orchestrator_provider);
      if (entry.execution_id !== cancelExecutionId || entry.native_agent_id ||
          !await port.canCancelUnclaimed?.({ root, entry })) {
        throw refuse('the execution changed or a worker may have claimed it');
      }
      if (await checkSubmittedOutput(root, entry)) throw refuse('this execution has submitted output');
      verified = 'the user cancelled an execution with no recorded worker claim';
    } else {
      verified = await verifyPreviousRunEnded({ root, session, state, entry, stageId, callerSessionId: sessionId, selfOwned });
    }
    const dirty = git('status', '--porcelain', '--untracked-files=all').trim();
    if (dirty && !cancelExecutionId) {
      const lines = dirty.split('\n');
      const planSetId = (await readExecutionInput({ root, execution_id: entry.execution_id }).catch(() => null))?.context?.plan_set_id || null;
      const changes = lines.map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }))
        .filter((change) => isStageDocumentTarget(stageId, planSetId, change.path));
      if (changes.length) {
        // Archive and restore only documents owned by this stage. Other changes remain in place.
        archive = join(session, 'runtime/restarts', `takeover-${randomUUID()}`);
        await mkdir(archive, { recursive: true, mode: 0o700 });
        const tracked = changes.filter((change) => change.status !== '??').map((change) => change.path);
        await writeFile(join(archive, 'worktree.patch'), tracked.length ? git('diff', '--binary', 'HEAD', '--', ...tracked) : '', { flag: 'wx', mode: 0o600 });
        for (const change of changes.filter((item) => item.status === '??')) {
          await mkdir(join(archive, 'untracked', dirname(change.path)), { recursive: true, mode: 0o700 });
          await cp(join(root, change.path), join(archive, 'untracked', change.path));
          await rm(join(root, change.path));
        }
        if (tracked.length) git('checkout', 'HEAD', '--', ...tracked);
      }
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
    await writeProjectedState(statePath, state, { reason: 'stage_takeover' });
    await refreshWorkflowProgress({ matching_workflow_count: 1, matching_workflows: [{ session_directory: session }], issues: [] }, 'StageTakeover');
    return { status: 'ready', stage_id: stageId, execution_id: entry.execution_id, ...await planOf(root, entry.execution_id), previous_session_id: previousSession, verified, backup: archive, ...(verified.includes('rejected by the completion gate') ? { rejected_feedback_path: stageExecutionPaths(root, entry.execution_id, { create: false }).files.feedback } : {}) };
  } catch (error) {
    if (archive) {
      await restoreProjectedState(statePath, original, { reason: 'rollback' });
      await writeFile(join(session, 'worktree.json'), originalRecord);
    }
    throw error;
  } finally { await releaseLock(); }
}
