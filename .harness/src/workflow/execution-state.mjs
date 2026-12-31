import { AGENT_PROVIDERS } from './agent-config.mjs';
import { isQuickFixRequest } from './quick-fix.mjs';
import { mkdir, unlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureTicketWorktrees, removeTicketWorktrees } from './ticket-batch.mjs';
import { acquireStateLock } from './state-lock.mjs';
import { resolveSkillSession, readSkillSessionJson } from './stage-runtime.mjs';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { currentClaudeHost, refreshWorkflowProgress } from './startup-state.mjs';
import { parseWorktreeRecord, recordWorkflowSession, recordWorktreeStage } from './worktrees.mjs';
import { submitsItself } from '../providers/worker-port.mjs';
import { defaultRecoveryProvider, loadRecoveryPort } from '../providers/workflow-recovery.mjs';
import { writeProjectedState } from './state-projection.mjs';
import { REQUIREMENTS_REVISION_STAGES, TACTICAL_DESIGN_STAGES, WORKTREE_STAGE, legacyMergedStages, mergedStageId, preSpecOrderViolation, tacticalImplementationOrderViolation } from './worktree-stages.mjs';
import { clearReopenCounts, markRequirementsRevision, markUserRevisionDownstream, recordReopen, resolveReopen, retainUnchangedStages, revalidationTree } from './stage-reopen.mjs';
import { assertDesignApproval, assertRequirementsApproval } from './user-inputs.mjs';
import { assertTacticalDesignGate, planSetDocument, readContextMap } from './domain-model-gate.mjs';
import { approvalText } from './strategic-map.mjs';
import { joinRequirements, REQUIREMENTS_REVIEW_DOCUMENT } from './requirements-review.mjs';
import { carryRequirementsApproval, isCurrentRequirementsCarry } from './requirements-approval-carry.mjs';
import { assertStageDomainSync } from '../domain/sync.mjs';
import { assertDesignFreezeGate } from './design-freeze-gate.mjs';
import { assertStakeholderAnalysisGate } from './stakeholder-analysis-gate.mjs';
import { assertRequirementsDocumentGate } from './requirements-document-gate.mjs';
import { retainUnchangedRequirementStages } from './requirements-id-diff.mjs';
import { appendStageEventsBestEffort, staleSnapshot, transitionEvents } from './stage-events.mjs';

const ACTIVE_WORKFLOW_STATES = new Set(['created', 'running', 'waiting', 'blocked']);

const ATTEMPT_OMITTED_KEYS = new Set(['attempts', 'publication', 'stale']);
export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid process identity');
  let boot;
  try { boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, boot, start: fields[19], state: fields[0] };
  } catch (error) { if (error.code === 'ENOENT') return { pid, boot, start: null }; throw error; }
}

// Stages run as native subagents of the orchestrator's CLI, so a stage is stopped only when its subagent reported the end.
export async function assertExecutionStopped(entry) {
  if (entry?.native_managed && entry.status !== 'running' && entry.native_finished === true) return;
  throw new Error(`Native subagent status is not confirmed; check it with inspect before retrying${entry?.execution_id ? ` (execution ${entry.execution_id})` : ''}`);
}

export async function completeExecutionState({ root, session_directory }) {
  const session = await resolveSkillSession(root, session_directory);
  const directory = 'runtime/orchestrator';
  await assertWorkspaceTarget(session, `${directory}/state.json`);
  const lock = join(session, directory, '.state.lock');
  const releaseLock = await acquireStateLock(lock);
  try {
    let workflow;
    try { workflow = await readSkillSessionJson({ root, session_directory: session, path: `${directory}/workflow.json` }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const state = workflow?.state || await readSkillSessionJson({ root, session_directory: session, path: `${directory}/state.json` });
    if (state.schema_version !== 1 || !state.current_stage || state.stages?.[state.current_stage]?.status !== 'completed') throw new Error('Current workflow stage is not completed');
    const stale = Object.entries(state.stages || {}).filter(([, entry]) => entry?.stale).map(([id]) => id);
    if (stale.length) throw new Error(`Workflow cannot complete: ${stale.join(', ')} ${stale.length > 1 ? 'are' : 'is'} stale after an upstream stage was reopened; re-run the stale stages in order`);
    state.status = 'completed';
    state.updated_at = new Date().toISOString();
    await writeProjectedState(join(session, directory, workflow?.state ? 'workflow.json' : 'state.json'), workflow?.state ? workflow : state, { reason: 'workflow_completed' });
    await refreshWorkflowProgress({ matching_workflow_count: 1, matching_workflows: [{ session_directory: session }], issues: [] }, 'WorkflowCompletion');
  } finally { await releaseLock(); }
}

// A fresh conversation may resume the same provider. Serialize this ownership-only
// update with worker bind/finish, and read the current state after taking the lock.
export async function rebindWorkflowController({ root, caller }) {
  if (!caller?.sessionId || !caller.provider) return;
  const session = join(root, '.io');
  const directory = 'runtime/orchestrator';
  const file = join(session, directory, 'state.json');
  const read = () => readSkillSessionJson({ root, session_directory: session, path: `${directory}/state.json` })
    .catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  const canRebind = (state) => state && state.status !== 'completed'
    && (state.orchestrator_provider || defaultRecoveryProvider) === caller.provider
    && state.orchestrator_session_id !== caller.sessionId;
  const initial = await read();
  if (!canRebind(initial?.state || initial)) return;
  const port = await loadRecoveryPort(caller.provider);
  const release = await acquireStateLock(join(session, directory, '.state.lock'));
  try {
    const raw = await read(), state = raw?.state || raw;
    if (!canRebind(state)) return;
    const previous = state.orchestrator_session_id || null;
    const updated = { ...state, orchestrator_session_id: caller.sessionId, ...port?.reboundSessionFields?.(caller.sessionId),
      previous_orchestrator_session_ids: [...new Set([...(state.previous_orchestrator_session_ids || []), ...(previous ? [previous] : [])])] };
    await writeProjectedState(file, raw?.state ? { ...raw, state: updated } : updated, { reason: 'orchestrator_rebound' });
    try {
      await recordWorkflowSession({ workspace_root: root, key: 'orchestrator', session_id: caller.sessionId,
        execution_id: state.stages?.[state.current_stage]?.execution_id || 'orchestrator-rebind', provider: caller.provider });
    } catch { /* The workflow state remains authoritative if its worktree record needs repair. */ }
    await appendStageEventsBestEffort(session, [{ kind: 'orchestrator_session_rebound', provider: caller.provider,
      previous_session_id: previous, session_id: caller.sessionId }]);
  } finally { await release(); }
}

// Moves a waiting workflow to the calling provider. Returns { transferred, code?, reason? }; nothing changes unless transferred.
export async function transferWorkflowController({ root, caller }) {
  const session = join(root, '.io');
  const directory = 'runtime/orchestrator';
  const file = join(session, directory, 'state.json');
  const read = () => readSkillSessionJson({ root, session_directory: session, path: `${directory}/state.json` })
    .catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  const refuse = (code, reason) => ({ transferred: false, code, reason });
  if (!caller?.sessionId || !caller.provider || process.env.HARNESS_STAGE_EXECUTION_ID) return refuse('TRANSFER_REFUSED', 'Only a verified orchestrator conversation can take over a workflow.');
  const port = await loadRecoveryPort(caller.provider);
  const release = await acquireStateLock(join(session, directory, '.state.lock'));
  try {
    const raw = await read(), state = raw?.state || raw;
    if (!state) return refuse('TRANSFER_REFUSED', 'There is no workflow state to transfer.');
    if (state.status === 'completed') return refuse('TRANSFER_REFUSED', 'The workflow is already completed.');
    const owner = state.orchestrator_provider || defaultRecoveryProvider;
    if (owner === caller.provider) return refuse('TRANSFER_NOT_NEEDED', `This workflow is already owned by ${owner}.`);
    const active = state.stages?.[state.current_stage];
    if (active?.status === 'running') return refuse('TRANSFER_REFUSED', `${state.current_stage} has a running stage worker owned by ${owner}.`);
    const previous = state.orchestrator_session_id || null, at = new Date().toISOString();
    const updated = { ...state, orchestrator_provider: caller.provider, orchestrator_session_id: caller.sessionId, ...port?.reboundSessionFields?.(caller.sessionId),
      previous_orchestrator_session_ids: [...new Set([...(state.previous_orchestrator_session_ids || []), ...(previous ? [previous] : [])])],
      orchestrator_transfers: [...(state.orchestrator_transfers || []), { from_provider: owner, to_provider: caller.provider, from_session_id: previous, to_session_id: caller.sessionId, at }] };
    await writeProjectedState(file, raw?.state ? { ...raw, state: updated } : updated, { reason: 'orchestrator_transferred' });
    try {
      await recordWorkflowSession({ workspace_root: root, key: 'orchestrator', session_id: caller.sessionId,
        execution_id: active?.execution_id || 'orchestrator-transfer', provider: caller.provider });
    } catch { /* The workflow state remains authoritative if its worktree record needs repair. */ }
    await appendStageEventsBestEffort(session, [{ kind: 'orchestrator_provider_transferred', from_provider: owner, provider: caller.provider,
      previous_session_id: previous, session_id: caller.sessionId }]);
    return { transferred: true };
  } finally { await release(); }
}

// A batch's clean ticket worktrees end with its execution; one holding uncommitted work stays for the retry to adopt.
export async function recordExecutionState(transition) {
  const recorded = await recordTransition(transition);
  const { root, input, status } = transition;
  if (!input.context?.plan_ids || !input.execution_id) return recorded;
  if (status !== 'running') {
    removeTicketWorktrees(root, input.execution_id, { keepDirty: true });
    return recorded;
  }
  // Only an admitted execution gets worktrees; one that cannot get them must not stay running.
  try { ensureTicketWorktrees(root, input.execution_id, input.context.plan_ids, input.context.plan_set_id); }
  catch (error) {
    await recordExecutionState({ ...transition, status: 'failed', code: 'EXECUTION_ERROR', nativeClaim: false });
    throw error;
  }
  return recorded;
}

// Reverses the `cancel` transition of an execution that had already submitted output.json, so finish can record it.
export async function restoreCancelledExecution({ root, input, executionId }) {
  const session = await resolveSkillSession(root, input.context?.control_session_directory || input.session_directory);
  const directory = 'runtime/orchestrator';
  const releaseLock = await acquireStateLock(join(session, directory, '.state.lock'));
  try {
    let workflow;
    try { workflow = await readSkillSessionJson({ root, session_directory: session, path: `${directory}/workflow.json` }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const state = workflow?.state || await readSkillSessionJson({ root, session_directory: session, path: `${directory}/state.json` });
    const [stage, entry] = Object.entries(state.stages || {}).find(([, item]) => item.execution_id === executionId) || [];
    const workflowStage = input.context?.parent_stage_id || stage;
    if (!entry || state.current_stage !== workflowStage) throw new Error('The execution is not the current execution of its stage');
    if (entry.status !== 'cancelled' || entry.code !== 'CANCELLED' || !entry.native_managed) throw new Error('Only a cancelled native execution can be restored');
    try { await readFile(join(session, 'runtime/executions', executionId, 'output.json')); }
    catch { throw new Error('The cancelled execution has no submitted output.json'); }
    if (Object.values(state.stages).some((item) => item.status === 'running')) throw new Error('Another stage is running');
    const staleBefore = staleSnapshot(state.stages);
    const restored = { ...entry, status: 'running', code: null, reason: null, result_ref: null, updated_at: new Date().toISOString() };
    delete restored.finished_at;
    delete restored.native_finished;
    state.stages = { ...state.stages, [stage]: restored };
    state.status = 'running';
    state.updated_at = restored.updated_at;
    const stateOnly = !input.context?.workflow_ref;
    if (!stateOnly) workflow.state = state;
    await writeProjectedState(join(session, directory, stateOnly ? 'state.json' : 'workflow.json'), stateOnly ? state : workflow, { reason: `${stage}:restored` });
    await appendStageEventsBestEffort(session, transitionEvents({ stage, entry: restored, state, before: staleBefore, nativeAgentBound: false, blockedExecutionId: null }));
    if (input.context?.plan_ids) ensureTicketWorktrees(root, executionId, input.context.plan_ids, input.context.plan_set_id);
    await refreshWorkflowProgress({ matching_workflow_count: 1, matching_workflows: [{ session_directory: session }], issues: [], codex_session_id: state.codex_session_id || null }, 'StageRuntime');
  } finally { await releaseLock(); }
}

async function recordTransition({ root, input, binding, status, code = null, result_ref = null, reason = null, nativeClaim = false, nativeAgentId = null, nativeAgentRebindVerified = false, nativeTerminalAgentId = null, instruction_delivery = null, recoverFromExecutionId = null, beforeTransition = null, documentCommit = null }) {
  if (nativeAgentId !== null && (typeof nativeAgentId !== 'string' || !/^(?:\/root\/)?[A-Za-z0-9][A-Za-z0-9._:\/-]{0,248}$/.test(nativeAgentId))) throw new Error('Invalid native subagent ID');
  const session = await resolveSkillSession(root, input.context?.control_session_directory || input.session_directory);
  const codexSessionId = input.context?.codex_session_id || ((input.context?.orchestrator_provider ?? 'codex') !== 'codex' ? null : process.env.CODEX_THREAD_ID || null);
  const orchestratorSessionId = input.context?.orchestrator_session_id || codexSessionId;
  const orchestratorProvider = input.context?.orchestrator_provider || (codexSessionId ? 'codex' : null);
  let stage = input.context?.stage_id || input.skill;
  const claudeHost = nativeClaim && orchestratorProvider === 'claude-code' ? await currentClaudeHost(root) : null;
  if ((orchestratorSessionId && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(orchestratorSessionId)) || (orchestratorProvider && !AGENT_PROVIDERS.includes(orchestratorProvider)) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(stage)) throw new Error('Invalid orchestrator session or stage ID');
  // Every path that records a stage as completed ends here, so the requirements and tactical design gates cannot be
  // accepted without the gate on the whole tactical-design.md. The earlier tactical stages are not gated.
  // The design-freeze gate likewise guards the last implementation-design stage (tactical-data) before to-ticket may split the design.
  // stakeholder-analysis likewise records the requester's features as settled and drops no anchored candidate.
  if (status === 'completed') { await assertStakeholderAnalysisGate({ root, input, envelope: { status, code } }); await assertRequirementsDocumentGate({ root, input, envelope: { status, code } }); await assertTacticalDesignGate({ root, input, envelope: { status, code } }); await assertDesignFreezeGate({ root, input, envelope: { status, code } }); if (code === 'OK') await assertStageDomainSync(root, input); }
  const directory = 'runtime/orchestrator';
  await assertWorkspaceTarget(session, `${directory}/workflow.json`);
  await mkdir(join(session, directory), { recursive: true });
  const lock = join(session, directory, '.state.lock');
  const releaseLock = await acquireStateLock(lock);
  try {
    let workflow;
    try { workflow = await readSkillSessionJson({ root, session_directory: session, path: `${directory}/workflow.json` }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    workflow ||= { schema_version: 1, stages: [] };
    const workflowStage = input.context?.parent_stage_id || stage;
    if (input.context?.workflow_ref && !workflow.stages?.some((item) => item.id === workflowStage)) throw new Error('Current stage is not in the workflow');
    let state = workflow.state;
    let migrated = false;
    if (!state) {
      try { state = await readSkillSessionJson({ root, session_directory: session, path: `${directory}/state.json` }); migrated = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (state && state.schema_version !== 1) throw new Error('Invalid workflow state schema');
    if (state && input.context?.workflow_ref && state.workflow_ref !== input.context.workflow_ref) throw new Error('Workflow reference mismatch');
    if (status === 'running' && input.skill === 'workflow-compose' && state && ACTIVE_WORKFLOW_STATES.has(state.status) && state.stages?.[stage]?.status !== 'running') throw new Error('Workflow already active');
    state ||= { schema_version: 1, workflow_ref: null, stages: {} };
    state.stages = legacyMergedStages(state.stages);
    if (state.stages?.[stage]?.execution_id !== input.execution_id && state.stages?.[mergedStageId(stage)]?.execution_id === input.execution_id) stage = mergedStageId(stage);
    const previousParent = state.orchestrator_session_id || null;
    if (input.context?.worktree_ref) delete state.codex_session_id;
    else if (codexSessionId && !state.codex_session_id) state.codex_session_id = codexSessionId;
    // Execution input records the worker's launch owner, not authority to replace
    // a controller that resumed the workflow while this worker was active.
    if (orchestratorSessionId && !previousParent) {
      state.orchestrator_session_id = orchestratorSessionId;
      state.orchestrator_provider = orchestratorProvider;
    }
    const previous = state.stages?.[stage];
    if (nativeTerminalAgentId !== null && (status === 'running' || !previous?.native_managed || previous.execution_id !== input.execution_id || previous.status !== 'running' || previous.native_agent_id !== nativeTerminalAgentId)) throw new Error('Native stage changed before terminal transition');
    if (nativeAgentId !== null && (status !== 'running' || !previous?.native_managed || previous.execution_id !== input.execution_id || previous.status !== 'running' || (previous.native_agent_id && previous.native_agent_id !== nativeAgentId && !nativeAgentRebindVerified))) throw new Error('Native subagent binding mismatch');
    if (nativeAgentRebindVerified && (nativeAgentId === null || status !== 'running' || !previous?.native_managed || previous.execution_id !== input.execution_id || previous.status !== 'running' || !previous.native_agent_id || previous.native_agent_id === nativeAgentId)) throw new Error('Invalid verified native subagent rebind');
    if (nativeAgentId !== null) {
      const parent = orchestratorSessionId || previousParent;
      const identity = (id) => submitsItself(binding.provider) ? id?.replace(/^\/root\//, '') : id;
      const reused = Object.values(state.stages).some((entry) => [entry, ...(entry.attempts || [])].some((attempt) =>
        attempt.execution_id !== input.execution_id && (attempt.native_agent_session_id ?? previousParent) === parent
        && identity(attempt.native_agent_id) === identity(nativeAgentId)));
      if (reused) throw new Error('Native subagent already served another execution in this session; start a fresh agent with a new ID');
    }
    if (nativeClaim && previous?.status === 'running') throw new Error('Stage already running; check the native subagent before retrying');
    if (status === 'running' && previous?.status === 'running' && previous.execution_id !== input.execution_id) {
      await assertExecutionStopped(previous);
      previous.status = 'failed'; previous.code = 'EXECUTION_ERROR'; previous.reason = 'Execution interrupted after its subagent ended'; previous.finished_at = new Date().toISOString();
    }
    if (recoverFromExecutionId) {
      if (status === 'running' || previous?.status !== 'failed' || previous.execution_id === input.execution_id || !previous.attempts?.some((attempt) => attempt.execution_id === input.execution_id)) throw new Error('Recovery target is not a preserved execution of the failed current stage');
      const failedAttempt = Object.fromEntries(Object.entries(previous).filter(([key]) => key !== 'attempts'));
      const attempts = previous.attempts.filter((attempt) => attempt.execution_id !== input.execution_id);
      const target = previous.attempts.find((attempt) => attempt.execution_id === input.execution_id);
      Object.assign(previous, target);
      previous.attempts = [...attempts, failedAttempt];
      previous.recovered_at = new Date().toISOString();
    }
    if (status !== 'running' && previous?.execution_id !== input.execution_id && !(input.skill === 'workflow-compose' && status === 'completed' && !previous)) throw new Error('Stage execution changed');
    if (beforeTransition) {
      if (status === 'running' || typeof beforeTransition !== 'function') throw new Error('Invalid terminal transition preparation');
      await beforeTransition();
    }
    const staleBefore = staleSnapshot(state.stages);
    const now = new Date().toISOString();
    let rewindTree;
    if (nativeClaim) {
      if (stage === WORKTREE_STAGE.INTERFACE && input.context?.contract_revalidation_from) {
        if (state.stages?.[stage]?.execution_id !== input.context.contract_revalidation_from || state.stages[stage].status !== 'completed' || state.stages[stage].code !== 'OK' || Object.values(state.stages).some((entry) => entry?.status === 'running')) throw new Error('Tactical contract revalidation requires the latest completed data stage and no running stage');
        let stale = false;
        try { await (await import('./tactical-contract-review.mjs')).assertCurrentTacticalContractReview({ root, state, planSetId: input.context.plan_set_id }); }
        catch (error) { if (!error.message.startsWith('DESIGN_NOT_FROZEN:')) throw error; stale = true; }
        if (!stale) throw new Error('Tactical contract revalidation requires a stale review');
        const downstream = [WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TACTICAL_CODE].filter((id) => state.stages?.[id]);
        const mark = { owner_stage: stage, blocked_stage: downstream.at(-1) || stage, reopened_for: input.execution_id, rerun_order: [stage, ...downstream], marked_at: new Date().toISOString(), reason: 'contract_revalidation' };
        for (const id of downstream) state.stages[id] = { ...state.stages[id], stale: mark };
      }
      if (stage === WORKTREE_STAGE.TO_TICKET) await (await import('./tactical-contract-review.mjs')).assertCurrentTacticalContractReview({ root, state, planSetId: input.context?.plan_set_id });
      const orderViolation = preSpecOrderViolation(state.stages, stage) || tacticalImplementationOrderViolation(state.stages, stage);
      if (orderViolation) throw new Error(orderViolation);
      await assertRequirementsApproval({ root, state, stage, planSetId: input.context?.plan_set_id, approval: input.context?.requirements_approval });
      await assertDesignApproval({ root, state, stage, planSetId: input.context?.plan_set_id, approval: input.context?.design_approval });
      const revision = input.context?.user_revision && REQUIREMENTS_REVISION_STAGES.includes(stage);
      if (revision) markRequirementsRevision(state, stage, input.context.requirements_revision_from, input.execution_id, now, input.context.revision_directives ?? {});
      // A user revision of a later design stage outdates every finished stage after it the same way.
      else if (input.context?.user_revision && [...TACTICAL_DESIGN_STAGES, WORKTREE_STAGE.INTERFACE].includes(stage)) markUserRevisionDownstream(state, stage, input.execution_id, now);
      if (!revision && previous?.stale && input.context?.revalidation_mark !== previous.stale.reopened_for) throw new Error('Stale execution input: prepare the stage again to revalidate the current upstream result');
      const reopen = input.context?.reopen;
      // A relaunch of an interrupted reopened owner keeps the reopen and stale marks already recorded.
      if (reopen?.reason === 'dependency_gap' && !reopen.resumed) {
        const plan = await resolveReopen({ root, session, state, ownerStage: stage, blockedExecutionId: reopen.blocked_execution_id, allowRepeated: reopen.allow_repeated === true });
        recordReopen(state, plan);
        for (const id of plan.mark) state.stages[id] = { ...state.stages[id], stale: plan.stale };
      }
      if (revision || reopen?.reason === 'dependency_gap' && !reopen.owner_ticket) rewindTree = await revalidationTree(root);
    }
    const priorWorkflowStatus = previous?.prior_workflow_status ?? (input.skill === 'workflow-compose' && state.status !== 'running' ? state.status : null);
    const entry = { ...previous, ...((stage === WORKTREE_STAGE.AGGREGATE_DESIGN || stage === WORKTREE_STAGE.CONTEXT_BOUNDARY || stage === WORKTREE_STAGE.TACTICAL_DESIGN) && status === 'completed' && code === 'OK' ? { merged_duties: true } : {}), status, execution_id: input.execution_id, model: binding.model, reasoning_effort: binding.reasoning_effort, code, result_ref, result_session_directory: input.session_directory, reason, updated_at: now };
    if (stage === WORKTREE_STAGE.DIAGNOSING_BUGS && isQuickFixRequest(input.scope)) entry.quick_fix = true;
    if (stage === WORKTREE_STAGE.TACTICAL_CODE && input.context?.requirements_revision_id) entry.requirements_revision_id = input.context.requirements_revision_id;
    if (instruction_delivery) { entry.instruction_delivery = instruction_delivery; if (instruction_delivery.phase) entry.phase = instruction_delivery.phase; }
    if (status === 'running') {
      if (input.skill === 'workflow-compose' && priorWorkflowStatus) entry.prior_workflow_status = priorWorkflowStatus;
      entry.started_at = previous?.execution_id === input.execution_id && previous.status === 'running' ? previous.started_at || now : now;
      if (previous?.execution_id !== input.execution_id) { delete entry.native_managed; delete entry.native_finished; delete entry.native_agent_id; delete entry.native_agent_session_id; delete entry.claude_host; delete entry.finished_at; delete entry.taken_over; delete entry.stale; delete entry.revalidation_tree; }
      if (nativeClaim) entry.native_managed = true;
      if (claudeHost && claudeHost.sessionId === orchestratorSessionId) entry.claude_host = claudeHost;
      if (rewindTree) entry.revalidation_tree = rewindTree;
      if (nativeClaim && stage === WORKTREE_STAGE.TACTICAL_DESIGN && input.context?.requirements_approval?.execution_id) entry.requirements_approval = input.context.requirements_approval.execution_id;
      if (nativeClaim && stage === WORKTREE_STAGE.TACTICAL_DESIGN && input.context?.requirements_approval?.execution_id) {
        // Best effort: without the record the next approval simply shows every default again.
        try { (await import('./requirements-document-gate.mjs')).recordApprovedRequirementsDefaults({ root, planSetId: input.context.plan_set_id }); } catch { /* keep the approval */ }
      }
      const carried = state.requirements_approval_carried;
      if (stage === WORKTREE_STAGE.TACTICAL_DESIGN && !input.context?.requirements_approval?.execution_id && isCurrentRequirementsCarry(carried) && carried.to_execution && carried.to_execution === state.stages?.[WORKTREE_STAGE.REQUIREMENTS]?.execution_id && carried.from_execution === previous?.requirements_approval) entry.requirements_approval = carried.to_execution;
      if (nativeClaim && input.context?.design_approval?.execution_id) entry.design_approval = input.context.design_approval;
      if (nativeAgentId !== null) {
        entry.native_agent_id = nativeAgentId;
        entry.native_agent_session_id = orchestratorSessionId || previousParent;
      }
      // An archived attempt keeps what readers look up (ids, binding, status, result); the stage-wide publication and stale
      // marks stay on the current entry only, so a stage retried many times does not copy them into every attempt.
      if (previous && previous.execution_id !== input.execution_id) entry.attempts = [...(previous.attempts || []), Object.fromEntries(Object.entries(previous).filter(([key]) => !ATTEMPT_OMITTED_KEYS.has(key)))];
    }
    else { entry.finished_at = now; if (entry.native_managed) entry.native_finished = true; if (/^[0-9a-f]{40}$/.test(documentCommit || '')) entry.document_commit_sha = documentCommit; }
    if (status === 'completed' && code === 'OK' && entry.revalidation_tree) {
      await retainUnchangedStages({ root, session, state, owner: entry, rewindId: input.context?.reopen?.blocked_execution_id || input.execution_id, resultRef: result_ref, resultSession: input.session_directory });
      delete entry.revalidation_tree;
    }
    if (status === 'completed' && code === 'OK') {
      clearReopenCounts(state, stage);
      // Ticket pair counts end when the blocked ticket completes, not when its dependency's rerun does.
      if (stage === WORKTREE_STAGE.TACTICAL_CODE) for (const id of input.context?.plan_ids || [input.context?.plan_id]) clearReopenCounts(state, `${stage}:${id}`);
    }
    if ([WORKTREE_STAGE.REQUIREMENTS, WORKTREE_STAGE.BOUNDED_CONTEXT].includes(stage) && status === 'completed' && code === 'OK' && input.context?.plan_set_id) {
      // The user's approval stays valid when the rerun's requirements.md normalizes to the complete approved document.
      const document = async (name) => (await planSetDocument(root, input.context.plan_set_id, name).catch(() => ({ text: null }))).text;
      const text = joinRequirements(await document('requirements.md'), await document(REQUIREMENTS_REVIEW_DOCUMENT));
      await carryRequirementsApproval({ root, state, entry, text: approvalText(text, await readContextMap(root), input.context.plan_set_id), executionId: input.execution_id, planSetId: input.context.plan_set_id, now });
    }
    state.stages = { ...state.stages, [stage]: entry };
    if (stage === WORKTREE_STAGE.REQUIREMENTS_FIX && status === 'completed' && code === 'OK' && input.context?.plan_set_id) {
      await retainUnchangedRequirementStages({ root, state, planSetId: input.context.plan_set_id, revisionExecutionId: input.execution_id, now });
    }
    state.status = input.skill === 'workflow-compose' && status === 'completed' ? (priorWorkflowStatus || 'created') : status === 'completed' || status === 'action_required' ? 'waiting' : status;
    // A verified quick fix has no publication, merge, or follow-on implementation step.
    if (stage === WORKTREE_STAGE.DIAGNOSING_BUGS && isQuickFixRequest(input.scope) && status === 'completed' && code === 'OK') state.status = 'completed';
    if (status === 'action_required') entry.status = 'waiting';
    if (input.skill === 'workflow-compose' && status === 'completed') {
      state.current_stage = WORKTREE_STAGE.WORKFLOW_COMPOSE;
    } else state.current_stage = workflowStage;
    const stageSkill = state.current_stage === WORKTREE_STAGE.WORKFLOW_COMPOSE ? WORKTREE_STAGE.WORKFLOW_COMPOSE : workflow.stages?.find((item) => item.id === state.current_stage)?.skill || (input.context?.parent_stage_id ? state.stages?.[input.context.parent_stage_id]?.skill : input.skill);
    if (!Object.values(WORKTREE_STAGE).includes(stageSkill)) throw new Error('Current stage is not in the workflow or stage enum');
    state.updated_at = now;
    if (input.skill === 'workflow-compose' && status === 'completed') state.workflow_ref = null;
    workflow.state = state;
    entry.skill = input.skill;
    const stateOnly = !input.context?.workflow_ref;
    await writeProjectedState(join(session, directory, stateOnly ? 'state.json' : 'workflow.json'), stateOnly ? state : workflow, { reason: `${stage}:${status}` });
    await appendStageEventsBestEffort(session, transitionEvents({ stage, entry, state, before: staleBefore, nativeAgentBound: nativeAgentId !== null, blockedExecutionId: input.context?.reopen?.blocked_execution_id ?? null }));
    if (input.context?.worktree_ref && state.current_stage) {
      const reference = input.context.worktree_ref;
      const record = parseWorktreeRecord(await readFile(reference, 'utf8'));
      const worktreeSession = await resolveSkillSession(root, record.session_directory);
      if (reference !== join(worktreeSession, 'worktree.json')) throw new Error('Invalid canonical worktree reference');
      await recordWorktreeStage({ workspace_root: record.workspace, repository_root: record.return_root, current_stage: stageSkill });
    }
    if (migrated && !stateOnly) await unlink(join(session, directory, 'state.json'));
    await refreshWorkflowProgress({ matching_workflow_count: 1, matching_workflows: [{ session_directory: session }], issues: [], codex_session_id: codexSessionId }, 'StageRuntime');
  } finally { await releaseLock(); }
}
