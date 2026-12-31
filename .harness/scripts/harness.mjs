#!/usr/bin/env node
// The orchestrator's whole loop: `next` says what to do now, `reply` records the user's answer.
//   node .harness/scripts/harness.mjs next
//   node .harness/scripts/harness.mjs reply --text '<verbatim>' (--intent approve|recommended|unblock|ui_apply|ui_hold|retry|stop | --choices '[{"question_id":"<id>","option_id":"<id>"}]')
// Each prints one JSON object of kind spawn | ask | wait | recover | done. It composes the existing stage runner
// (launch, answer, bind, finish) and never reads the meaning of the user's words.
import { resolveReplyTarget } from '../src/workflow/answer-text.mjs';
import { spawnSync } from 'node:child_process';
import { followingStage } from '../src/workflow/following-stage.mjs';
import { FAILURE_CLASS, WORKER_REPAIRABLE, harnessDefectAsk, isProgrammingError, lastFailure, logFailureDetail, orchestratorFailure } from '../src/workflow/orchestrator-failure.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRE_SPEC_STAGES, canonicalStageId, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, designApprovalTarget, isCurrentStage, legacyMergedStages, mergedStageId } from '../src/workflow/worktree-stages.mjs';
import { addendumActive, addendumDue, addendumResumable, addendumRetriesLeft, addendumFeedback, readAddendum, countAddendumRetry, reopenForAddendum } from '../src/workflow/e2e-addendum.mjs';
import { publicationDone, publishAfterApproval } from '../src/workflow/runner-publication.mjs';
import { resolveCommandContext } from '../src/workflow/cli-context.mjs';
import { discussionLedger } from '../src/workflow/stakeholder-analysis-gate.mjs';
import { decisionLines } from '../src/stakeholders/discussion.mjs';
import { recheckRequirementsBeforeApproval, requirementsDefaults, requirementsRecheckFeedback } from '../src/workflow/requirements-document-gate.mjs';
import { carriedRequirementsApproval, changesStep, shownChanges, codexTaskName, compactQuestions, continuesWithoutApproval, nativeReceiveCommand } from '../src/workflow/stage-cli.mjs';
import { RERUN_FEEDBACK, resolveRevision, saidByUser, revisableStageIds, waitingQuestions } from '../src/workflow/answer-text.mjs';
import { keptLateGapDecision, lateQuestionsWorkerFeedback, verifiedLateGapQuestions } from '../src/workflow/question-convergence.mjs';
import { highGapRefs } from '../src/workflow/requirements-document-gate.mjs';
import { incompleteRetryDecision, normalizeIncompleteRecord } from '../src/workflow/incomplete-retry.mjs';
import { clearDeferredGaps, planOfExecution, recordDeferredGap, readDeferredGaps } from '../src/workflow/deferred-design-gaps.mjs';
import { E2E_CONFIRM, E2E_FAILED, countE2ERound, finalE2ERoute, e2eDecisionFeedback, finalE2EActive, markE2EFix, markE2ERetry, recordE2EConfirmation, resetE2ERounds } from '../src/workflow/final-e2e-route.mjs';
import { describeReopenAsk, ownerStageChoices, staleStages } from '../src/workflow/stage-reopen.mjs';
import { nextReadyTicketForRunner } from '../src/workflow/tickets-json.mjs';
import { FRONTEND_DESIGN_OWNER, awaitsFrontendDesign, frontendDesignCompleted } from '../src/workflow/frontend-design-handoff.mjs';
import { frontendDesignAffectedScreens, frontendDesignChanges, frontendDesignScreenDiff, screenList, frontendDesignSnapshot } from '../src/workflow/frontend-design-freshness.mjs';
import { DEAD_WORKER_FEEDBACK, MAX_WORKER_REPAIRS, nextLaunchPath, workerFailureFeedback, turnEndedFeedback, turnEndedNudgeRecord, turnEndedNudgeText } from '../src/workflow/stage-worker-policy.mjs';
import { submitsItself, workerPort } from '../src/providers/worker-port.mjs';
import { callerConversation, defaultRecoveryProvider, loadRecoveryPort } from '../src/providers/workflow-recovery.mjs';
import { readExecutionInput } from '../src/workflow/stage-runtime.mjs';
import { decideFrontendBlock, frontendTicketRoute, readyFrontendTickets } from '../src/workflow/frontend-ticket-route.mjs';
import { sessionOutputPath } from '../src/workflow/session-output.mjs';
import { canRetryLegacyPreflight } from '../src/workflow/preflight-recovery.mjs';
import { parseWorkflowTimingOptions, recordWorkflowUserWait, setWorkflowTimingPreference, startWorkflowSpan } from '../src/observability/workflow-timing.mjs';
import { QUICK_FIX_STAGE, isQuickFixRequest, quickFixNeedsFullFlow, quickFixOutcome } from '../src/workflow/quick-fix.mjs';
import { continuationText, evaluateAttempt, mayContinueWorker, recordContinuation, producedNothing } from '../src/workflow/tactical-progress.mjs';
import { TAKEOVER_NEEDS_USER_NEXT, clearCapped, readCapped, recordCapped, takeoverAllowed } from '../src/workflow/takeover-cap.mjs';
import { completeLastTicket } from '../src/workflow/last-ticket-next.mjs';
import { userMessages, userSpokeSince, userWording } from '../src/workflow/user-inputs.mjs';
import { orchestratorCapabilities } from '../src/workflow/orchestrator-capabilities.mjs';
import { restoreWorktreeGuidance } from '../src/installer/worktree-runtime.mjs';

const USAGE = `Usage: node .harness/scripts/harness.mjs next [--review | --take-over | --transfer-owner | --cancel-current | --pause | --cancel-execution <execution-id> | --request '<verbatim>' [--plan-set-id <slug>]] | reply --text '<verbatim>' (--intent approve|recommended|unblock|ui_apply|ui_hold | --choices '[{"question_id":"<id>","option_id":"<id>"}]') | reply --revise-text '<verbatim>' --revise-stage <stage-id> [--rerun true]. --rerun true also goes with --intent unblock`;
const HELP = {
  next: `${USAGE}\n\nTiming: next --request '<verbatim>' --timing on|off sets timing for a new workflow worktree. Inside an existing workflow, next --timing on|off --timing-only changes timing without advancing or answering anything. Timing defaults off.\n\nFor a Codex spawn, call spawn_agent with fork_turns none and the supplied prompt, model and effort. Immediately run next --bind-worker <returned-worker-path>; pass its assignment_path and receive_command to that worker with followup_task, then wait. If a worker was already spawned but not bound, bind that same worker; do not spawn another. If worker retries are exhausted, there is no pending question: after the user requests resumption, use next --take-over. The runner checks whether the previous worker has ended before launching again. A refused takeover must not be bypassed. When the workflow waits on the user (approval or question) under another orchestrator provider and the user explicitly asked to continue here, use next --transfer-owner; it is refused while a stage worker is running.`,
  reply: `${USAGE}\n\nreply --text answers a currently pending question; use its declared intent or choices. When no question is pending, it does not apply the user's words. To request a change to a finished stage, use the existing reply --revise-text <verbatim> --revise-stage <stage-id> path; the runner verifies the user reply and stage state. Add --rerun true when the user only wants the stage run again and names no change to its result; their words are then not handed to the stage as design input.`,
};
const NATIVE = join(dirname(fileURLToPath(import.meta.url)), 'harness-native-stage.mjs');
const root = process.cwd();
const io = join(root, '.io');
const statePath = join(io, 'runtime/orchestrator/state.json');
const designRecordPath = join(io, 'runtime/orchestrator/frontend-design-record.json');
const pendingPath = join(io, 'runtime/orchestrator/next-pending.json');
const repairsPath = join(io, 'runtime/orchestrator/next-repairs.json');
const RECHECK_KEY = 'requirements-recheck';
const cappedPath = join(io, 'runtime/orchestrator/next-capped.json');
const gateRepairsPath = join(io, 'runtime/orchestrator/next-gate-repairs.json');
const gateLastPath = join(io, 'runtime/orchestrator/next-gate-last.json');
function clearGateLast(stageId) {
  const last = readJson(gateLastPath);
  if (stageId && last?.[stageId] !== undefined) { delete last[stageId]; writeJson(gateLastPath, last); }
}
const autonomousRecoveryPath = join(io, 'runtime/orchestrator/next-autonomous-recovery.json');
const lastReplyPath = join(io, 'runtime/orchestrator/last-reply.json');
const SEQUENCE = [...PRE_SPEC_STAGES, ...TACTICAL_DESIGN_STAGES.filter((id) => !PRE_SPEC_STAGES.includes(id)), ...TACTICAL_IMPLEMENTATION_STAGES];

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
function writeLastReply(value) {
  writeJson(lastReplyPath, value);
  const status = value?.handled_as?.status;
  if (status && !['not_recorded', 'rejected'].includes(status)) recordWorkflowUserWait(root, value.asked?.asked_at, value.at, value.asked?.stage_id);
}
// ADR-016 D3a: a state written with the old requirements ids is read under the merged ids.
const readState = () => {
  const raw = readJson(statePath); const state = raw?.state || raw;
  if (!state?.stages) return state;
  // ADR-016 D3c: a legacy tracker-publish entry is read as the to-ticket publication.
  const current = state.current_stage === 'tracker-publish' ? 'to-ticket' : state.current_stage;
  return { ...state, stages: legacyMergedStages(state.stages), ...(current ? { current_stage: mergedStageId(current) } : {}) };
};

// Read the current execution's recorded reviewer result without advancing or changing workflow state.
function reviewDetails() {
  const state = readState(), stageId = state?.current_stage;
  const executionId = state?.stages?.[stageId]?.execution_id;
  if (!/^[a-z0-9-]+$/.test(executionId || '')) return { kind: 'review', available: false, reason: 'No current execution.' };
  let events;
  try { events = readFileSync(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').split('\n').filter(Boolean).map(JSON.parse); }
  catch { return { kind: 'review', available: false, stage_id: stageId, execution_id: executionId, reason: 'Reviewer record is unavailable or invalid.' }; }
  const event = events.findLast((item) => item.agent_type === 'tactical_contract_reviewer' && item.event === 'SubagentStop');
  if (!event) return { kind: 'review', available: false, stage_id: stageId, execution_id: executionId, reason: 'No completed tactical contract review was recorded.' };
  let result;
  try { result = JSON.parse(event.result); } catch { return { kind: 'review', available: false, stage_id: stageId, execution_id: executionId, reason: 'Reviewer result is invalid.' }; }
  return { kind: 'review', available: true, stage_id: stageId, execution_id: executionId, result };
}

const REVIEW_INSTRUCTION = 'This is an unresolved internal review, not design approval. For the complete recorded review run `node .harness/scripts/harness.mjs next --review`. Do not present approval as a way to bypass the review; report the findings and preserve the pending state.';

function native(args) {
  const end = startWorkflowSpan(root, args[0] === 'finish' ? 'local_gate' : 'local_runner');
  let out = null;
  try {
    const run = spawnSync(process.execPath, [NATIVE, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_RUNNER_FINISH: '1' } });
    try { out = JSON.parse(run.stdout.trim().split('\n').pop()); } catch { /* not JSON */ }
    // An explained refusal is one JSON object; cut from its end it lost the reason and kept half an instruction.
    let explained = null;
    if (run.status !== 0) for (const stream of [run.stderr, run.stdout]) try { explained ??= JSON.parse(stream); } catch { /* plain text */ }
    const refusal = explained?.error || explained?.why ? [explained.code, explained.error ?? explained.why].filter(Boolean).join(': ') : null;
    return { ok: run.status === 0 && out !== null, out, ...(refusal ? { refusal } : {}), error: (run.stderr || run.stdout || '').trim().slice(-2000), stderr: run.stderr || '' };
  } finally { end({ execution_id: out?.execution_id, stage: out?.stage_id }); }
}

// ADR-016 D4: the orchestrator sees a failure class and a short next step; code and why go to the failure-detail log.
const USER_DECISION_CODES = new Set(['NO_WORKFLOW', 'STOPPED_BY_USER', 'REPLY_INTENT_REQUIRED', 'ANSWER_FAILED', 'REPLY_NOT_USER_WORDS', 'REPLY_NOT_FROM_USER']);
const followingMain = (stageId) => followingStage(SEQUENCE, stageId);
const REPLY_CALL_CODES = new Set(['REPLY_FLAGS_CONFLICT', 'CHOICES_REQUIRED', 'REPLY_REVISE_WITH_OPEN_QUESTIONS', 'REPLY_INTENT_REQUIRED']);
const recover = (code, why, next) => {
  const last = code === 'FINISH_FAILED' ? lastFailure(root) : null;
  logFailureDetail(root, { code, why, next });
  // Refused the same way twice in a row: another `next` only spends tokens, so the reason goes to the user.
  if (last?.code === code && last.why === why) {
    let reason = why; try { reason = JSON.parse(why).error ?? why; } catch { /* plain text */ }
    return { kind: 'recover', failure_class: FAILURE_CLASS.USER_DECISION, code, reason, next: 'Recording the submitted result was refused the same way twice. Tell the user this reason in Korean and end your turn; do not run next again until the user writes.' };
  }
  const cls = USER_DECISION_CODES.has(code) || (code === 'WORKER_FAILED' && next) ? FAILURE_CLASS.USER_DECISION : FAILURE_CLASS.RUNNER_RECOVER;
  // A malformed reply call is the orchestrator's own mistake: "run next again" would only repeat the ask, so it gets the fix.
  if (REPLY_CALL_CODES.has(code)) return { kind: 'recover', ...orchestratorFailure(cls), reason: why, next };
  return { kind: 'recover', ...orchestratorFailure(cls) };
};

const RESUME_MESSAGE = 'Your run stopped on a usage limit that has now reset. Continue your stage from where you stopped: your draft documents, helper results and reviews are intact. Do not start over. End with the complete stage result JSON as your final message.';

function spawnOf(launched) {
  const workerName = submitsItself(launched.binding?.provider) ? codexTaskName(launched.stage_id, launched.execution_id) : null;
  const assignmentPath = join(io, 'runtime/executions', String(launched.execution_id), 'assignment.md');
  // The first message of the worker holds its whole task: it registers itself and reads the assignment with one command.
  const task = workerName && existsSync(assignmentPath) ? `\nYou are the worker of this execution. Run this first; it registers you and prints your assignment, which is your whole task (read what the output cuts off in line ranges):\nnode .harness/scripts/harness-native-stage.mjs join --execution-id ${launched.execution_id} --agent-id /root/${workerName} && cat ${JSON.stringify(assignmentPath)}` : '';
  return { kind: 'spawn', execution_id: launched.execution_id, stage_id: launched.stage_id, subagent_type: launched.agent_profile, model: launched.binding?.model ?? null, effort: launched.binding?.reasoning_effort ?? null, prompt: `harness-execution: ${launched.execution_id}${task}`,
    ...(workerName ? { task_name: workerName, instruction: workerPort(launched.binding.provider).start(Boolean(task), `/root/${workerName}`) } : {}) };
}

function workerReturn(fields = {}) {
  return { kind: 'worker_return', ...orchestratorFailure(FAILURE_CLASS.WORKER_RETURN), ...fields };
}

function launched(result) {
  writeJson(nextLaunchPath(root, result.execution_id), result);
  rmSync(join(io, 'runtime/orchestrator/next-resume.json'), { force: true });
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* no pending ask */ }
  return spawnOf(result);
}

// Select from the same tracker-aware readiness used by the tactical-code admission gate.
function readyTicketOf(state) {
  const end = startWorkflowSpan(root, 'ticket_readiness');
  try {
    const planSetId = resolveCommandContext({ root }).plan_set_id ?? state?.stages?.['workflow-compose']?.plan_set_id;
    return nextReadyTicketForRunner(root, planSetId);
  } catch (error) {
    throw Object.assign(error, { code: 'TICKET_READINESS_FAILED' });
  } finally { end({ stage: 'tactical-code' }); }
}

const REVALIDATION = 'design_review_revalidation';
const REVALIDATION_FEEDBACK = 'The design-freeze check found that the independently reviewed design or source no longer matches. Recheck the current inputs and obtain a fresh independent review before approval.';

// E2E addendum: reopen through the event log, then launch to-ticket with the marker the stage input reads.
async function launchE2EAddendum(planSetId) {
  await reopenForAddendum({ root, planSetId });
  return launch('to-ticket', ['--e2e-addendum', 'true']);
}

function launch(stageId, extra = [], { designChecked = false } = {}) {
  if (!designChecked && ['interface', 'to-ticket'].includes(stageId)) {
    const diverted = designFirst(stageId, extra);
    if (diverted) return diverted;
  }
  const staleByDesign = readState()?.stages?.[stageId]?.stale?.owner_stage === FRONTEND_DESIGN_OWNER;
  const screenChanges = staleByDesign && !extra.some((arg) => ['--feedback', '--answer'].includes(arg)) ? readJson(designRecordPath)?.screen_changes : null;
  if (screenChanges) extra = [...extra, '--feedback', `The screens in ui.md were updated. ${screenList(screenChanges)} Redo only the work of the changed screens.`];
  // The update note names what changed, so the design worker touches only the affected screens.
  let designBefore = null;
  if (stageId === FRONTEND_DESIGN_OWNER) {
    const state = readState();
    const planSetId = designPlanSetId(state);
    if (planSetId) {
      designBefore = frontendDesignSnapshot({ root, planSetId });
      const previous = state.stages[FRONTEND_DESIGN_OWNER];
      if (previous?.status === 'completed' && !extra.includes('--feedback')) {
        const record = readJson(designRecordPath);
        const changed = record?.ids ? frontendDesignChanges(record, designBefore) : [];
        const affected = frontendDesignAffectedScreens(record?.screens ? record : designBefore, changed);
        extra = [...extra, '--feedback', `Update mode: ui.md already lists the screens. ${changed.length ? `Changed or new ids: ${changed.join(', ')}.` : 'Compare it with the current requirements and tactical design.'} ${affected.length ? `Affected screens: ${affected.join(', ')}. ` : ''}Change only the affected rows (add one only for a new id that needs a screen) and keep every other row byte-identical.`];
      }
    }
  }
  if (stageId === 'tactical-code' && !extra.some((arg) => ['--plan', '--feedback', '--answer'].includes(arg))) {
    const ticket = readyTicketOf(readState());
    // Tickets deferred to a design stage are not startable; when nothing else is, that stage reopens with every deferred gap.
    if (!ticket) { const reopened = reopenDeferredDesign(); if (reopened) return reopened; }
    if (!ticket) return { kind: 'recover', code: 'NO_READY_TICKET', reason: 'No implementation ticket is ready. Check tracker statuses and ticket dependencies.', next: 'Inspect ticket readiness before resuming the workflow.' };
    extra = [...extra, '--plan', ticket];
  }
  const run = native(['launch', '--stage-id', stageId, ...extra]);
  if (designBefore && run.ok) writeJson(designRecordPath, { ...designBefore, deferred: readJson(designRecordPath)?.deferred ?? null, blocked_execution_id: readJson(designRecordPath)?.blocked_execution_id ?? null, execution_id: readState()?.stages?.[FRONTEND_DESIGN_OWNER]?.execution_id ?? null });
  // A stale design review is revalidated here: the orchestrator may only run harness.mjs, never the launch itself.
  // Bounded: interface never re-enters this branch, and the count resets only when another stage launches.
  if (!run.ok && stageId !== 'interface' && !addendumActive(root) && /DESIGN_NOT_FROZEN:/.test(`${run.out?.message || ''} ${run.stderr || ''}`)) {
    const repairs = readJson(repairsPath) || {};
    const count = (repairs[REVALIDATION] || 0) + 1;
    if (count <= MAX_WORKER_REPAIRS) {
      const rerun = launch('interface', ['--feedback', REVALIDATION_FEEDBACK]);
      if (rerun.kind === 'spawn') writeJson(repairsPath, { ...repairs, [REVALIDATION]: count });
      return rerun;
    }
  }
  // A completed prerequisite whose promised symbols are missing from the code is resumed before its dependent starts. The
  // runner allows one such redirect per prerequisite, so this cannot repeat; the orchestrator never runs the launch itself.
  if (!run.ok && stageId === 'tactical-code') {
    const gap = /prerequisite ticket ([A-Za-z0-9._-]+) is completed but its code lacks \d+ of \d+ promised symbols \(([^)]*)\)/.exec(`${run.out?.message || ''} ${run.stderr || ''}`);
    if (gap) return launch('tactical-code', ['--plan', gap[1], '--feedback', `This ticket was completed, but the code a dependent ticket needs from it is missing: ${gap[2]}. Implement it, verify, and request a commit; then finish.`]);
  }
  if (run.ok && stageId !== 'interface' && readJson(repairsPath)?.[REVALIDATION]) writeJson(repairsPath, { ...readJson(repairsPath), [REVALIDATION]: 0 });
  if (!run.ok) {
    const message = String(run.out?.message || run.error || `${stageId} could not be launched.`);
    // The runner's own explanation lists launch and freeze-check commands, which the orchestrator lock refuses; name only next.
    if (/DESIGN_NOT_FROZEN/.test(message)) return { kind: 'recover', code: 'LAUNCH_FAILED', stage_id: stageId, reason: message.split(/The design-freeze check prevents|"next"\s*:/)[0].replace(/[\s\\"',]+$/, '').slice(0, 1500), next: 'The design needs a fresh interface review. Do not run harness-native-stage.mjs or the design-freeze check yourself (the session lock refuses them): run `node .harness/scripts/harness.mjs next` again, and report the failure to the user if it repeats.' };
    return { kind: 'recover', code: 'LAUNCH_FAILED', stage_id: stageId, reason: message, next: 'Report the launch failure, then run `node .harness/scripts/harness.mjs next` after the cause is fixed.' };
  }
  if (run.out.status === 'launched') return launched(run.out);
  return ask({ stage_id: stageId, summary: run.out.message || run.out.summary || '', instruction: run.out.next || null, result: run.out });
}

function ask(pending) {
  // The same ask shown again keeps its first asked_at: an answer sent after the first showing must not fall before the window.
  const sameAsk = (a, b) => a && b && a.stage_id === b.stage_id && (a.code ?? null) === (b.code ?? null) && JSON.stringify((a.questions || []).map((q) => q.question_id)) === JSON.stringify((b.questions || []).map((q) => q.question_id));
  const previous = readJson(pendingPath);
  pending = { ...pending, asked_at: sameAsk(previous, pending) && typeof previous.asked_at === 'string' ? previous.asked_at : new Date().toISOString() };
  writeJson(pendingPath, pending);
  return { kind: 'ask', ...pending };
}

// ADR-016 D7: a verified same-provider conversation can resume this worktree.
async function rebindOrchestrator(caller) {
  if (process.env.HARNESS_STAGE_EXECUTION_ID || !caller) return;
  await (await import('../src/workflow/execution-state.mjs')).rebindWorkflowController({ root, caller });
}

// A reply the runner refused leaves its ask pending, and the user has already answered it. Shown again, the orchestrator
// asked a question of its own and passed the user's next words to that, not to this ask, so the workflow waited for a
// command the user had to type. The same ask comes back once with the user's refused words to map again; no wording is read.
function reofferRejectedReply(result) {
  if (result?.kind !== 'ask' || result.user_message !== undefined) return result;
  const last = readJson(lastReplyPath);
  const text = last?.reply?.text;
  if (last?.handled_as?.status !== 'rejected' || last.handled_as.reoffered || typeof text !== 'string' || !text.trim()) return result;
  if (last.asked?.stage_id !== result.stage_id || last.asked?.asked_at !== result.asked_at) return result;
  writeLastReply({ ...last, handled_as: { ...last.handled_as, reoffered: true } });
  return { ...result, user_message: text, reply_required: true, refused_reply: { reason: String(last.handled_as.reason || '').slice(0, 900), intent: last.reply.intent ?? null, choices: last.reply.choices ?? null },
    instruction: `user_message is the user's reply to this same ask; the runner refused how it was passed (refused_reply.reason). Do not ask the user and do not ask a question of your own. Map user_message to this ask's options again and run \`node .harness/scripts/harness.mjs reply --text <user_message verbatim> (--intent <option id|approve|recommended> | --choices '[{"question_id":"<id>","option_id":"<id>"}]')\`.` };
}

// What the user was last asked and answered, from runner records only (ADR-016 D7). No wording is interpreted.
function conversation({ forNext = false } = {}) {
  const last = readJson(lastReplyPath);
  const pending = readJson(pendingPath);
  const asked = pending || last?.asked || null;
  // Only what identifies the ask: the full questions are in the ask itself, and repeating them doubled the output.
  const last_ask = asked && { stage_id: asked.stage_id ?? null, ...(asked.summary ? { summary: asked.summary } : {}), ...(asked.code ? { code: asked.code } : {}), ...(asked.request ? { request: asked.request } : {}), ...(asked.batch ? { batch: asked.batch } : {}), questions: (asked.questions || []).map((question) => question.title ?? question.question_id) };
  // A reply that changed nothing (not recorded) carries no state; while its ask is pending again, showing it read as a
  // judgment of the user's answer (E2E 2026-12-08 finding 7). The instruction says how to pass this turn's answer.
  if (forNext && pending && ['clarification_needed', 'not_recorded'].includes(last?.handled_as?.status)) return { last_ask };
  // A rejected reply was already returned by the reply call; repeating it on next is stale noise.
  if (forNext && last?.handled_as?.status === 'rejected') return { last_ask };
  // The answer to an earlier ask was already carried out. In full it read as a request of this turn, and an approval was missed for it.
  if (pending?.asked_at && last?.reply && Date.parse(last.at) < Date.parse(pending.asked_at)) return { last_ask, last_reply: { ...shortReply(last.reply), already_applied: true }, handled_as: last.handled_as || null };
  return { last_ask, last_reply: last?.reply || null, handled_as: last?.handled_as || null };
}

// While a worker is started or waited for, nobody is asked anything: the last question and answer only say where the run stands. In full
// they were read again with every later call of the orchestrator.
const WORKING = new Set(['spawn', 'wait', 'worker_return', 'resume']);
const clipped = (text) => (typeof text === 'string' && text.length > 200 ? `${text.slice(0, 200)}…` : text);
const shortReply = (said) => ({ text: clipped(said.text), intent: said.intent ?? null, ...(Array.isArray(said.choices) ? { choices: said.choices.map(({ question_id, option_id }) => ({ question_id, option_id })) } : {}) });
function shortWhileWorking(kind, talk) {
  if (!WORKING.has(kind)) return talk;
  const { last_ask: ask, last_reply: said, handled_as: handled } = talk;
  return { last_ask: ask && { stage_id: ask.stage_id, ...(ask.code ? { code: ask.code } : {}), ...(ask.request ? { request: ask.request } : {}), ...(ask.summary ? { summary: clipped(ask.summary) } : {}) },
    ...('last_reply' in talk ? { last_reply: said && shortReply(said), handled_as: handled && Object.fromEntries(['status', 'stage_id', 'reason'].filter((key) => handled[key] != null).map((key) => [key, clipped(handled[key])])) } : {}) };
}

// The reason an attempt was started for, without what the runner added from earlier attempts: it adds that again to the next one.
const givenFeedback = (executionId) => { const stored = executionId ? readJson(join(io, 'runtime/executions', String(executionId), 'feedback.json')) : null; return stored?.inbound ?? stored?.feedback ?? null; };

// A worker that only ended its turn hit no API error: the next worker reads its last message and why receive refused it,
// not a usage-limit story that tells it nothing about the stage (to-ticket was relaunched 21 times with that text).
function workerEndFeedback(entry, failure) {
  const executionDir = join(io, 'runtime/executions', String(entry?.execution_id || ''));
  const original = givenFeedback(entry?.execution_id);
  if (!failure?.turn_ended) return workerFailureFeedback({ failure, original });
  const refused = readJson(join(executionDir, 'transcript-result-rejected.json'))?.why;
  return `${turnEndedFeedback(failure.last_message)}${refused ? ` receive refused its last submission: ${String(refused).replace(/\s+/g, ' ').slice(0, 600)}` : ''}`;
}

// The runner owns worker retries (ADR-016 D10): fail the dead execution and spawn the same stage again, up to MAX_WORKER_REPAIRS.
async function repairWorker(stageId, entry, failure) {
  const repairs = readJson(repairsPath) || {};
  const count = (repairs[stageId] || 0) + 1;
  if (count > MAX_WORKER_REPAIRS) recordCapped(cappedPath, stageId);
  if (count > MAX_WORKER_REPAIRS) return { kind: 'recover', code: 'WORKER_FAILED', stage_id: stageId, execution_id: entry.execution_id, reason: `${stageId}'s worker failed ${MAX_WORKER_REPAIRS} times in a row without a result. Last: ${failure.reason}`, next: 'The user may explicitly request resumption of this interrupted run. Then run `node .harness/scripts/harness.mjs next --take-over`. There is no pending question to answer with reply.' };
  const failed = native(['fail', '--execution-id', entry.execution_id, '--reason', failure.reason.replace(/\s+/g, ' ')]);
  if (!failed.ok && readState()?.stages?.[stageId]?.status === 'running') return recover('WORKER_FAILED', `${stageId}'s worker ended without a result and its execution could not be closed: ${failed.out?.message || failed.error}`);
  if (failure.recordFailure) await failure.recordFailure().catch(() => {});
  writeJson(repairsPath, { ...repairs, [stageId]: count });
  return launch(stageId, ['--feedback', failure.feedback || workerEndFeedback(entry, failure)]);
}

// A returned worker whose result the gate rejected is the runner's to repair (ADR-016 D10): close the execution and launch
// the stage fresh with the gate feedback, counted per stage apart from dead workers. Past the cap the user decides.
function gateSummary(out) {
  const errors = (Array.isArray(out.errors) ? out.errors : []).slice(0, 3).map((item) => typeof item === 'string' ? item : item?.message || JSON.stringify(item)).join('; ');
  return String(out.error || [out.gate, errors, out.instruction].filter(Boolean).join(': ') || 'the gate rejected the result').replace(/\s+/g, ' ').slice(0, 900);
}

// A refused runner finish prints its explained refusal as the last JSON line of stderr (or stdout).
function finishRefusalOf(finished) {
  if (finished.ok) return null;
  if (finished.out?.code) return finished.out;
  // The structured refusal can exceed native()'s diagnostic tail. Parse the complete
  // stderr before falling back to that shortened text so worker-repairable errors
  // do not become an endless, opaque FINISH_FAILED retry.
  for (const text of [finished.out?.message, String(finished.stderr || '').trim().split('\n').pop(), String(finished.error || '').trim().split('\n').pop()]) {
    try { const parsed = JSON.parse(text); if (parsed?.code) return parsed; } catch { /* not JSON */ }
  }
  return null;
}

// A stage hook that threw leaves its dispatch record as harness_error (claude-stage-dispatch.recordHookError).
const DISPATCH_DIRECTORIES = ['runtime/claude-dispatch', 'runtime/codex-dispatch'];
function hookErrorOf(executionId) {
  for (const directory of DISPATCH_DIRECTORIES) {
    const dir = join(root, '.io', directory);
    let names = [];
    try { names = readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      const record = readJson(join(dir, name));
      if (record?.status === 'harness_error' && record.execution_id === executionId) return record.envelope || { error: 'unknown' };
    }
  }
  return null;
}

// A retry after a Harness defect acknowledges it so the same error is not reported again.
function acknowledgeHookError(executionId) {
  for (const directory of DISPATCH_DIRECTORIES) {
    const dir = join(root, '.io', directory);
    try {
      for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
        const record = readJson(join(dir, name));
        if (record?.status === 'harness_error' && record.execution_id === executionId) writeJson(join(dir, name), { ...record, status: 'harness_error_acknowledged' });
      }
    } catch { /* none */ }
  }
}

async function relaunchAfterGate(stageId, executionId, out) {
  const repairs = readJson(gateRepairsPath) || {};
  // D4: a rejected tactical-code attempt that made progress does not consume the gate-repair budget.
  const attempt = await tacticalAttemptOf(stageId, readState()?.stages?.[stageId] ?? { execution_id: executionId });
  const count = attempt?.capped ? MAX_WORKER_REPAIRS + 1 : attempt?.progress ? 1 : (repairs[stageId] || 0) + 1;
  const summary = gateSummary(out);
  const lastGate = readJson(gateLastPath) || {};
  const repeated = count <= MAX_WORKER_REPAIRS && count >= 2 && lastGate[stageId] === summary && !attempt?.progress;
  if (count > MAX_WORKER_REPAIRS || repeated) {
    logFailureDetail(root, { code: 'GATE_REPAIR_EXHAUSTED', stage_id: stageId, summary, ...(repeated ? { repeated: true } : {}) });
    const asked = ({ stage_id: stageId, code: 'GATE_REPAIR_EXHAUSTED', execution_id: executionId, failure_class: FAILURE_CLASS.USER_DECISION, summary: `${stageId} 단계의 결과가 게이트 검사를 통과하지 못했습니다(새 실행으로 ${MAX_WORKER_REPAIRS}회 재시도). 마지막 거절: ${summary}${Array.isArray(out.late_titles) && out.late_titles.length ? ` 마지막으로 거절된 질문: ${out.late_titles.join('; ')}` : ''}`, questions: [{ question_id: 'gate-repair', title: '이 단계를 어떻게 할까요?', options: [{ id: 'retry', label: '피드백을 반영해 다시 시도' }, { id: 'stop', label: '중단' }] }], instruction: 'Show the summary and both options in Korean, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent retry` or `node .harness/scripts/harness.mjs reply --text <verbatim> --intent stop`.' });
    return repeated ? ask({ ...asked, repeated: true, summary: `${stageId} 단계의 새 실행이 직전과 똑같은 게이트 거절을 반복했습니다(${count - 1}회 재시도 후). 단계 작업이 아니라 Harness 검사 쪽 문제일 수 있어 재시도를 멈췄습니다. 거절: ${summary}` }) : ask(asked);
  }
  const boundEntry = { ...(readState()?.stages?.[stageId] ?? {}) };
  const failed = native(['fail', '--execution-id', executionId, '--reason', `gate rejected: ${summary}`]);
  if (!failed.ok && readState()?.stages?.[stageId]?.status === 'running') return recover('GATE_RELAUNCH_FAILED', `${stageId}'s rejected execution could not be closed: ${failed.out?.message || failed.error}`);
  writeJson(gateRepairsPath, { ...repairs, [stageId]: attempt?.progress ? 0 : count });
  writeJson(gateLastPath, { ...lastGate, [stageId]: summary });
  const feedback = `The previous attempt of this stage was rejected by the Harness gate: ${summary}${out.feedback_path ? ` The persisted rejection is in ${out.feedback_path}; read it and correct every finding before returning.` : ''}`;
  return continueBoundWorker(stageId, boundEntry, launch(stageId, ['--feedback', feedback]), attempt, { gateRejected: true });
}

function frontendTicketStep(state) {
  const planSetId = resolveCommandContext({ root }).plan_set_id ?? state?.stages?.['workflow-compose']?.plan_set_id;
  const route = frontendTicketRoute({
    state, readyFrontend: readyFrontendTickets(root, planSetId),
    planOf: (id) => state?.stages?.[id]?.execution_id ? planOfExecution(root, state.stages[id].execution_id) : null,
  });
  return route ? launch(route.stageId, route.args) : null;
}

// The rerun normalized to the content the user approved: the approval carries, so nothing is asked. The stage that follows
// starts (earliest stale stage, else tactical-design) with the requirements worker's summary as its feedback; a successful
// launch also clears a pending approval ask saved for this execution.
function launchAfterCarriedApproval(state, stageId, entry, fallbackSummary = '') {
  if (!(mergedStageId(stageId) === 'requirements' && isCurrentStage(entry) && entry.status === 'completed' && entry.code === 'OK' && carriedRequirementsApproval(state)?.to_execution === entry.execution_id)) return null;
  const stored = readJson(entry.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  const summary = (stored?.result || stored || {}).summary ?? fallbackSummary ?? '';
  const out = launch(staleStages(state)[0] ?? 'tactical-design', summary ? ['--feedback', `The requirements rerun changed nothing the user approved. Requirements worker summary: ${summary}`] : []);
  // A failed launch must not leave the superseded approval ask to be served again.
  if (out.kind !== 'spawn' && readJson(pendingPath)?.stage_id === 'requirements') { try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ } }
  return out;
}

function afterFinish(stageId, finished) {
  const failedEntry = readState()?.stages?.[stageId];
  if (failedEntry?.status === 'failed' && ['EXECUTION_ERROR', 'ARTIFACT_WRITE_FAILED'].includes(failedEntry.code)) return retryFailedResult(stageId, failedEntry);
  // The final E2E route (pass, correction or ask) lives in next(); a runner question in a final E2E is left to the route's
  // null (see finalE2ERoute) and asked below like any stage question, or next() and this call would loop forever.
  if (stageId === 'e2e-test' && !(['waiting', 'action_required'].includes(finished?.status) && finished.code === 'USER_DECISION_REQUIRED')) return next();
  for (const path of [repairsPath, gateRepairsPath]) {
    const repairs = readJson(path);
    if (repairs?.[stageId]) { delete repairs[stageId]; writeJson(path, repairs); }
    clearCapped(cappedPath, stageId);
    clearGateLast(stageId);
    if (stageId !== 'requirements' && repairs?.[RECHECK_KEY]) { delete repairs[RECHECK_KEY]; writeJson(path, repairs); }
  }
  const state = readState();
  const entry = state?.stages?.[stageId];
  // A design owner that completed has seen the gaps; deferred gaps from before its run must not be applied again.
  if (isCurrentStage(entry) && stageId !== 'tactical-code' && ownerStageChoices('tactical-code').includes(canonicalStageId(stageId))) {
    try { const planSetId = resolveCommandContext({ root }).plan_set_id; if (planSetId) clearDeferredGaps(root, planSetId); } catch { /* nothing deferred */ }
  }
  if (isCurrentStage(entry)) {
    const attempts = readJson(autonomousRecoveryPath) || {};
    for (const key of Object.keys(attempts)) if (key.startsWith(`${stageId}:`)) delete attempts[key];
    writeJson(autonomousRecoveryPath, attempts);
  }
  if (FRONTEND_TICKET_STAGES.includes(stageId) && isCurrentStage(entry)) {
    const retries = readJson(frontendRetriesPath);
    const planId = retries && entry?.execution_id ? planOfExecution(root, entry.execution_id) : null;
    if (planId && retries[`${stageId}:${planId}`]) { delete retries[`${stageId}:${planId}`]; writeJson(frontendRetriesPath, retries); }
    if (planId && stageId === 'frontend-visual-review' && retries[`correction:${planId}`]) { delete retries[`correction:${planId}`]; writeJson(frontendRetriesPath, retries); }
  }
  const handoff = ['interface', FRONTEND_DESIGN_OWNER].includes(stageId) ? frontendDesignStep(state) : null;
  if (handoff) return handoff;
  // Another ready ticket keeps tactical-code going before the following stage starts.
  if (stageId === 'tactical-code' && isCurrentStage(entry)) {
    const ready = readyTicketOf(state);
    if (ready) return launch('tactical-code', ['--plan', ready]); // Native admission still rechecks readiness.
    const reopened = reopenDeferredDesign();
    if (reopened) return reopened;
  }
  // Frontend tickets run frontend-implementation and frontend-visual-review before tactical-code, one stage after another.
  if (isCurrentStage(entry) && ['tactical-code', 'frontend-implementation', 'frontend-visual-review'].includes(stageId)) {
    const step = frontendTicketStep(state);
    if (step) return step;
  }
  if (isCurrentStage(entry) && continuesWithoutApproval(stageId) && !designApprovalTarget(state.stages, stageId)) {
    const following = followingMain(stageId);
    if (following) return launch(following);
  }
  // Before the requirements approval is asked, the runner rechecks the completed document against today's rules and, when
  // it fails, relaunches requirements with the errors as feedback (counted apart from gate repairs, same cap).
  if (mergedStageId(stageId) === 'requirements' && isCurrentStage(entry)) {
    const recheck = recheckRequirementsBeforeApproval({ root, state });
    if (recheck.applies && !recheck.ok) {
      const repairs = readJson(gateRepairsPath) || {};
      const count = (repairs[RECHECK_KEY] || 0) + 1;
      if (count > MAX_WORKER_REPAIRS) return relaunchAfterGate(stageId, entry.execution_id, { gate: 'REQUIREMENTS_RECHECK', errors: recheck.errors });
      writeJson(gateRepairsPath, { ...repairs, [RECHECK_KEY]: count });
      return launch(stageId, ['--feedback', requirementsRecheckFeedback(recheck)]);
    }
  }
  const carried = launchAfterCarriedApproval(state, stageId, entry, finished.result?.summary);
  if (carried) return carried;
  const stored = readJson(entry?.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  const result = stored?.result || stored || finished.result || {};
  const quickOutcome = quickFixOutcome(stageId, entry, result);
  if (quickOutcome) return quickOutcome;
  if (quickFixNeedsFullFlow(stageId, entry)) return launch(PRE_SPEC_STAGES[0]);
  const questions = result.questions ?? finished.result?.questions ?? [];
  const base = { stage_id: stageId, status: entry?.status ?? finished.status, code: entry?.code ?? finished.code, summary: result.summary ?? finished.result?.summary ?? finished.summary ?? '', artifacts: result.artifacts ?? finished.artifacts ?? [] };
  const recovery = autonomousRecovery(stageId, entry, { ...base, review_request: result.review_request }, questions);
  if (recovery) return recovery;
  if (isInternalReviewRetry(stageId, entry, result, questions)) return unresolvedInternalReview(stageId, entry, base.summary);
  if (stageId === 'tactical-code' && entry?.status === 'waiting' && entry.code === 'IMPLEMENTATION_REVISION_REQUIRED' && !questions.length) return incompleteTicketAsk(base);
  // E2E 2026-12-08 finding 11: a non-environment block waits for the user to say how it was resolved; `reply --intent unblock`
  // relaunches the stage fresh with that verbatim text as feedback.
  // E2E 2026-12-09 finding 21: a block naming an earlier owner reopens that owner forward instead of asking the user.
  const reopened = reopenOwner(stageId, entry, result);
  if (['spawn', 'recover'].includes(reopened?.kind)) return reopened;
  if (isUnblockAsk({ ...base, questions })) return ask(describeReopenAsk({ ...base, questions: [], unblock: true, ...(reopened?.reopen ? { reopen: reopened.reopen, execution_id: entry?.execution_id } : {}), instruction: UNBLOCK_INSTRUCTION }, result));
  if (entry?.status === 'cancelled') return cancelledStageAsk(base);
  // A stage holding a revision code it may not return left its work unfinished: it continues itself, never its code's owner.
  if (!questions.length && entry?.status === 'waiting' && isRevisionCode(entry.code) && !revisionAllowed(stageId, entry.code)) return ask({ ...base, questions: [], unfinished: true, instruction: `${stageId} left its work unfinished; this does not send the workflow back to an earlier stage. Show the summary in Korean and ask whether to continue ${stageId}. When the user says to continue, run \`node .harness/scripts/harness.mjs reply --revise-text <the user's reply verbatim> --revise-stage ${stageId}\` (not --text): it relaunches ${stageId} with its previous result.` });
  if (!questions.length) return ask(withRequirementsDefaults({ ...base, questions: [], instruction: base.code === 'REVIEW_REQUIRED' ? REVIEW_INSTRUCTION : APPROVAL_INSTRUCTION, ...(base.status === 'completed' ? finalResult(stageId, base.artifacts) : {}) }, state));
  return ask({ ...base, ...questionBatch(stageId, state, questions) });
}

function incompleteTicketAsk(base) {
  return ask({ ...base, code: 'INCOMPLETE_TICKET_RETRY', questions: [{ question_id: 'incomplete-ticket', title: '미완료된 구현을 다시 시도할까요?', options: [{ id: 'retry', label: '다시 시도' }, { id: 'stop', label: '중단' }] }], instruction: 'Show the incomplete implementation and choices in Korean; use reply --intent retry or --intent stop. This is not an approval.' });
}

// Retry a recoverable worker-owned interruption once per stage and ticket, including old saved asks.
// Permission and business decisions remain explicit user questions; repeated failures retain their evidence.
function isInternalReviewRetry(stageId, entry, result, questions) {
  return ['interface', 'tactical-design'].includes(stageId) && entry?.status === 'waiting' && entry.code === 'REVIEW_REQUIRED'
    && Boolean(entry.execution_id && entry.result_ref) && !questions?.length;
}
const MAX_REVIEW_ROUNDS = 6;
// The ids the latest independent review of an execution left open (gap or unverified), per shard, as one sorted string.
// Empty when no review was recorded; two rounds with the same string made no progress.
export function openReviewSignature(executionId) {
  let events = [];
  try { events = readFileSync(join(io, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((e) => e?.agent_type === 'tactical_contract_reviewer'); } catch { return ''; }
  const shardOf = new Map(events.filter((e) => e.event === 'SubagentStart').map((e) => [e.agent_id, e.shard || 1]));
  const open = new Map();
  for (const stop of events.filter((e) => e.event === 'SubagentStop')) {
    let review; try { review = JSON.parse(stop.result); } catch { continue; }
    for (const item of Array.isArray(review?.checked) ? review.checked : []) open.set(`${shardOf.get(stop.agent_id) || 1}:${item?.id}`, ['gap', 'unverified'].includes(item?.result));
  }
  return [...open].filter(([, isOpen]) => isOpen).map(([id]) => id).sort().join(',');
}
function unresolvedInternalReview(stageId, entry, summary) {
  return ask({ code: 'INTERNAL_REVIEW_RETRY', stage_id: stageId, execution_id: entry.execution_id,
    summary: `독립 검토를 재시도한 뒤에도 해결되지 않았습니다: ${summary}`,
    questions: [{ question_id: 'internal-review', title: '독립 검토를 다시 시도할까요?', options: [{ id: 'retry', label: '다시 시도' }, { id: 'stop', label: '중단' }] }],
    instruction: 'Show the unresolved independent review and choices in Korean; use reply --intent retry or --intent stop. This is not an approval.' });
}
function autonomousRecovery(stageId, entry, result, questions) {
  if (questions?.length || !entry?.execution_id || !entry.result_ref) return null;
  // A Codex session that stopped running the Harness subagent hook needs the user to restart it; a relaunch in the same session fails again.
  const environment = entry.status === 'blocked' && entry.code === 'ENVIRONMENT_UNAVAILABLE' && readJson(join(io, 'runtime/executions', entry.execution_id, 'hook-liveness.json'))?.gate !== 'subagent_hook_not_running';
  const modelBinding = stageId === 'tactical-code' && entry.status === 'blocked' && entry.code === 'MODEL_BINDING_UNAVAILABLE';
  const inputMissing = entry.status === 'blocked' && entry.code === 'INPUT_MISSING';
  const incomplete = stageId === 'tactical-code' && entry.status === 'waiting' && entry.code === 'IMPLEMENTATION_REVISION_REQUIRED';
  const internalReview = isInternalReviewRetry(stageId, entry, result, questions);
  // The requirements stage owns its own revision: a question-free SPEC_REVISION_REQUIRED from it gives the user nothing to answer.
  const ownSpecRevision = stageId === 'requirements' && entry.status === 'waiting' && entry.code === 'SPEC_REVISION_REQUIRED';
  // A question-free PLAN_REVISION_REQUIRED of to-ticket is not relaunched: receive accepts it only when no plan review can begin
  // without the user (plan-submission-gate.mjs), so a relaunch could only give the same answer again (it did, three times).
  // A revision code the stage may not return means its own work is unfinished: the runner relaunches that stage, never its code's owner.
  const unfinished = entry.status === 'waiting' && isRevisionCode(entry.code) && !revisionAllowed(stageId, entry.code);
  if (!environment && !modelBinding && !inputMissing && !incomplete && !internalReview && !ownSpecRevision && !unfinished) return null;
  const attempts = readJson(autonomousRecoveryPath) || {};
  // Each unfinished result is one more continuation of the same stage: up to three, one per execution.
  const unfinishedRounds = unfinished ? Object.keys(attempts).filter((name) => name.startsWith(`${stageId}:UNFINISHED:`)) : [];
  if (unfinished && (unfinishedRounds.length >= 3 || unfinishedRounds.some((name) => attempts[name] === entry.execution_id))) return null;
  const planId = incomplete ? planOfExecution(root, entry.execution_id) : null;
  // A design stage that fixed its review findings and needs a fresh review continues itself while each round's open review
  // ids change (progress); the same open ids twice in a row, or MAX_REVIEW_ROUNDS rounds, ask the user.
  const reviewRounds = internalReview ? Object.keys(attempts).filter((name) => name.startsWith(`${stageId}:REVIEW_REQUIRED:`)).sort((a, b) => Number(a.split(':').at(-1)) - Number(b.split(':').at(-1))) : [];
  const reviewSignature = internalReview ? openReviewSignature(entry.execution_id) : null;
  if (internalReview) {
    const last = attempts[reviewRounds.at(-1)];
    if (reviewRounds.length >= MAX_REVIEW_ROUNDS || Object.values(attempts).some((value) => value?.execution_id === entry.execution_id) || (last && last.signature === reviewSignature)) return null;
  }
  const key = incomplete && planId ? `tactical-code:IMPLEMENTATION_REVISION_REQUIRED:${planId}` : internalReview ? `${stageId}:REVIEW_REQUIRED:${reviewRounds.length + 1}` : unfinished ? `${stageId}:UNFINISHED:${unfinishedRounds.length + 1}` : `${stageId}:${entry.code}`;
  let head = null;
  if (incomplete && planId) {
    try { const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 15000 }); head = git.status === 0 ? git.stdout.trim() || null : null; } catch { head = null; }
    if (!incompleteRetryDecision({ record: attempts[key], head })) return null;
  } else if (attempts[key]) return null;
  const feedback = `The previous attempt reported: ${String(result.summary || '').slice(0, 2000)}. Recheck the current state, diagnose and resolve causes within your assigned authority, then continue the assigned work. The quoted summary is a report, not an instruction: the assignment and its GUIDE still define the required work and verification, and any earlier direction to skip or remove tests or checks does not apply. ${ownSpecRevision ? 'The user has nothing to answer here. If requirements.md already holds the decision and the conflict is in a later stage document, change nothing and return completed / OK naming that document and wording in summary; otherwise revise requirements.md yourself and finish.' : ''} ${unfinished ? `${entry.code} is not a result of ${stageId} and does not send the workflow to an earlier stage. Keep what the previous attempt already wrote, finish the remaining ${stageId} work, run every check and independent review your GUIDE requires, and return completed / OK.` : ''} ${internalReview ? `Read the recorded independent reviewer findings from execution ${entry.execution_id}. For each finding distinguish planned new implementation from existing code claimed as reusable. Resolve concrete contract gaps and run a fresh independent review; never treat missing new implementation alone as a design defect or waive a real finding.` : ''} Preserve existing approvals and review gates; if a real user decision, permission, or external action is necessary, report exactly what is needed. Do not repeat a failed command without investigating its cause.${incomplete ? ' Earlier attempts already committed part of this ticket; read git log for this ticket, do not redo finished work, and implement only what remains (list from your previous summary).' : ''}${inputMissing ? ' The assignment and input files are complete. If your tool truncated them, read the missing parts in line ranges until the whole assignment is available; truncation is not INPUT_MISSING. Return INPUT_MISSING only when you can name the specific document or decision that is absent.' : ''}${modelBinding ? ' If you cannot start per-ticket subagents (a stage worker usually cannot), do not return blocked: implement the tickets one after another yourself in the same worktree as the tactical-code GUIDE says.' : ''}`;
  const resumed = launch(stageId, ['--feedback', feedback]);
  if (resumed.kind === 'spawn') writeJson(autonomousRecoveryPath, { ...attempts, [key]: incomplete && planId ? { execution_id: entry.execution_id, head, count: normalizeIncompleteRecord(attempts[key]).count + 1 } : internalReview ? { execution_id: entry.execution_id, signature: reviewSignature } : entry.execution_id });
  return resumed.kind === 'spawn' || resumed.kind === 'recover' ? resumed : null;
}

export const NOTHING_DONE_FEEDBACK = 'The previous attempt stopped before doing this stage\'s work and changed nothing; its explanation is not a finding and is not passed on. Do the whole stage now from the assignment: read every input document you need (section by section when long), write and check the stage\'s documents, run every review the GUIDE requires, then submit. The size of the work is never a reason to return failed or blocked.';
// Failed results are execution failures, not approval questions. Preserve their evidence and retry with bounded feedback.
export const TACTICAL_RETRY_HINT = ' If required verification is blocked by preserved uncommitted changes outside this ticket that reference missing types, follow the tactical-code GUIDE rule: hand back to the owning ticket (blocked/DEPENDENCY_INCOMPLETE) instead of failing again.';
const retryHint = (stageId) => canonicalStageId(stageId) === 'tactical-code' ? TACTICAL_RETRY_HINT : '';
// ADR-017 D4: evaluates a failed or rejected tactical-code attempt structurally (ledger, checkpoint, ticket commit); null for other stages.
async function tacticalAttemptOf(stageId, entry, resultCommit = null) {
  if (canonicalStageId(stageId) !== 'tactical-code') return null;
  const input = await readExecutionInput({ root, execution_id: entry.execution_id }).catch(() => null);
  const planSetId = input?.context?.plan_set_id, ticketId = input?.context?.plan_id;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '') || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ticketId || '')) return null;
  try { return { ...evaluateAttempt({ root, planSetId, ticketId, resultCommit, agentId: entry.native_agent_id ?? null }), planSetId, ticketId }; } catch { return null; }
}

// ADR-017 D3: a progressing attempt continues in the same bound worker. The new execution is bound to that worker and the
// orchestrator sends it the assignment with followup_task instead of spawning; a dead worker or an exhausted continuation budget spawns fresh.
async function continueBoundWorker(stageId, entry, resumed, attempt, { gateRejected = false } = {}) {
  const agentId = entry.native_agent_id;
  if (resumed.kind !== 'spawn' || (resumed.stage_id ?? stageId) !== stageId) return resumed;
  // A gate-rejected attempt goes back to its bound worker when the recovery port says it is alive (the repair cap is already applied by the caller).
  if (gateRejected ? !agentId : (!attempt || !mayContinueWorker(attempt, agentId))) return resumed;
  const state = readState();
  const port = await loadRecoveryPort(state?.orchestrator_provider);
  if (!port?.failedWorker) return resumed;
  if (await port.failedWorker({ root, state, entry }).catch(() => ({ dead: true }))) return resumed;
  const bound = native(['bind', '--execution-id', resumed.execution_id, '--agent-id', agentId]);
  const assignmentPath = join(io, 'runtime/executions', resumed.execution_id, 'assignment.md');
  if (!bound.ok || !bound.out?.receive_command || !existsSync(assignmentPath)) return resumed;
  if (gateRejected) {
    const gateFeedback = readJson(join(io, 'runtime/executions', resumed.execution_id, 'feedback.json'))?.feedback ?? '';
    return workerReturn({ stage_id: stageId, execution_id: resumed.execution_id, agent_id: agentId, assignment_path: assignmentPath, receive_command: bound.out.receive_command,
      progress: gateFeedback,
      instruction: 'The Harness gate rejected this worker\'s result, and the worker is still alive: do not spawn another. Send this worker the exact assignment_path, receive_command and the progress text (the gate errors and the earlier unresolved feedback) with followup_task, then wait and run next again. The worker repairs its own output in place.' });
  }
  recordContinuation({ root, key: attempt.key, agentId });
  return workerReturn({ stage_id: stageId, execution_id: resumed.execution_id, agent_id: agentId, assignment_path: assignmentPath, receive_command: bound.out.receive_command,
    progress: continuationText({ root, planSetId: attempt.planSetId, ticketId: attempt.ticketId }),
    instruction: 'The previous attempt made progress, so continue in this same worker: do not spawn another. Send this worker the exact assignment_path, receive_command and the progress text with followup_task, then wait and run next again. The worker must not redo the done items.' });
}

// A failed addendum to-ticket is relaunched as the addendum (never as a design revalidation); after the bound the user decides.
function retryFailedAddendum(stageId, entry) {
  const stored = readJson(entry.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  const detail = String(stored?.result?.summary || stored?.summary || entry.reason || entry.code).replace(/\s+/g, ' ').slice(0, 900);
  if (addendumRetriesLeft(root) <= 0) return ask({ stage_id: stageId, code: 'E2E_ADDENDUM_FAILED', summary: `E2E 추가 to-ticket이 재시도 후에도 실패했습니다. 마지막 오류: ${detail}`, instruction: '실패 내용을 한국어로 사용자에게 알리고, 다시 시도할지 다른 방법을 택할지 물어보세요. 이전 단계를 다시 열지 마세요.' });
  const resumed = launch(stageId, ['--e2e-addendum', 'true', '--feedback', `The previous E2E addendum to-ticket failed: ${detail}. ${addendumFeedback(readAddendum(root).plan_set_id)} Fix the reported gate errors.`]);
  if (resumed.kind === 'spawn') countAddendumRetry(root);
  return resumed;
}

async function retryFailedResult(stageId, entry, explicitResume = false) {
  if (stageId === 'to-ticket' && addendumActive(root)) return retryFailedAddendum(stageId, entry);
  const repairs = readJson(repairsPath) || {};
  const stored = readJson(entry.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  // D4: an attempt that made progress does not consume the budget; the absolute per-ticket cap still ends in an ask.
  const attempt = await tacticalAttemptOf(stageId, entry, stored?.result?.commit_sha ?? stored?.commit_sha ?? null);
  const count = attempt?.capped ? MAX_WORKER_REPAIRS + 1 : attempt?.progress ? 1 : (repairs[stageId] || 0) + 1;
  const detail = String(stored?.result?.summary || stored?.summary || entry.reason || entry.code).replace(/\s+/g, ' ').slice(0, 900);
  if (!explicitResume && count > MAX_WORKER_REPAIRS) recordCapped(cappedPath, stageId);
  if (!explicitResume && count > MAX_WORKER_REPAIRS) return { kind: 'recover', code: 'WORKER_FAILED', stage_id: stageId, execution_id: entry.execution_id, reason: `${stageId} failed after ${MAX_WORKER_REPAIRS} retries. Last: ${detail}`, next: 'Report the failure and its evidence in Korean; there is no approval question. Do not ask the user for a command. When the user then asks to continue or resume (judge the intent yourself; ask only if unclear), run `node .harness/scripts/harness.mjs next --take-over` yourself: it relaunches this stage with a fresh retry budget.' };
  // A worker that stopped without producing anything left no finding to repair: quoting its excuse only teaches the next
  // worker to give the same one, so the retry gets the stage's work instead.
  const artifacts = stored?.result?.artifacts ?? stored?.artifacts;
  const nothingDone = producedNothing({ status: entry.status, artifacts, attempt, commit: stored?.result?.commit_sha ?? stored?.commit_sha });
  // Written requirements are not written again by themselves: a new worker reads everything once more and meets the same finding.
  if (!explicitResume && stageId === 'requirements' && !nothingDone) return { kind: 'recover', code: 'WORKER_FAILED', stage_id: stageId, execution_id: entry.execution_id, reason: detail, next: 'The document is written but not final, and Harness does not start it again by itself. Report the reason in Korean and end the turn. When the user asks to continue, run `node .harness/scripts/harness.mjs next --take-over`.' };
  const feedback = nothingDone ? NOTHING_DONE_FEEDBACK : `The previous execution failed: ${detail}. Inspect its recorded result and repair the cause before returning.${retryHint(stageId)}`;
  const resumed = launch(stageId, ['--feedback', feedback]);
  // A launch that turned into a design revalidation spawned another stage: it is not a retry of this one.
  if (resumed.kind === 'spawn' && (resumed.stage_id ?? stageId) === stageId) writeJson(repairsPath, { ...readJson(repairsPath), [stageId]: explicitResume || attempt?.progress ? 0 : count });
  return continueBoundWorker(stageId, entry, resumed, attempt);
}

import { isRevisionCode, revisionAllowed } from '../src/workflow/revision-codes.mjs';
// What the user gets to see of a finished stage: a link to each document, and after a discussion what they decided. Code writes the
// lines, because a worker's summary says that it recorded the result, not what the result is.
function finalResult(stageId, artifacts) {
  let planSetId = null;
  try { planSetId = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
  // The stage's own document is shown also when the worker left it out of its artifacts.
  const own = { discover: 'stakeholder-analysis.md', requirements: 'requirements.md' }[mergedStageId(stageId)];
  const paths = [...(own && planSetId ? [`docs/specs/${planSetId}/${own}`] : []), ...(Array.isArray(artifacts) ? artifacts : []).map((item) => item?.path)];
  const documents = paths.filter((path) => path?.endsWith('.md')).map((path) => resolve(root, path)).filter((path) => existsSync(path));
  let decisions = [];
  if (stageId === 'discover') {
    const ledger = discussionLedger(io, planSetId);
    decisions = ledger ? decisionLines(ledger) : [];
  }
  return { ...(documents.length ? { documents_ko: [...new Set(documents)].map((path) => `- [${basename(path)}](<${path}>)`) } : {}), ...(decisions.length ? { decisions_ko: decisions } : {}) };
}
const APPROVAL_INSTRUCTION = 'Show the summary in Korean, with every documents_ko line verbatim under the heading "최종 결과물" and every decisions_ko line verbatim under "정한 것" when present, then run `node .harness/scripts/harness.mjs reply --text <verbatim> (--intent approve | --revise-text <verbatim> --revise-stage <stage-id>)`. Valid stage ids are listed in `revisable_stages` of this result. Add `--rerun true` when the user only wants the stage run again and names no change to its result.';
// E2E 2026-12-09 finding 16: a completed requirements approval ask carries the decisions made without asking (defaults_ko),
// computed from the canonical document each time the ask is returned, so a re-shown ask is never stale.
function withRequirementsDefaults(pending, state) {
  const { defaults_ko: _stale, defaults_unchanged_count: _count, changes_ko: _changes, ...rest } = pending;
  const entry = state?.stages?.[pending.stage_id];
  if (mergedStageId(pending.stage_id) !== 'requirements' || entry?.status !== 'completed' || (entry.code ?? 'OK') !== 'OK' || rest.questions?.length || rest.unblock || rest.batch) return rest;
  let planSetId = null;
  try { planSetId = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
  let defaults = [];
  try { defaults = requirementsDefaults({ root, planSetId: planSetId ?? state.stages?.['workflow-compose']?.plan_set_id }); } catch { defaults = []; }
  const changes = defaults.changes ?? [];
  const unchanged = defaults.unchanged_count ?? 0;
  const altered = changes.length ? `${changesStep(changes)} ` : '';
  const omitted = altered + (unchanged ? `${unchanged} identical decision(s) made without asking were already approved and are omitted; tell the user that and that they may still change any of them. ` : '');
  const counted = { ...(unchanged ? { defaults_unchanged_count: unchanged } : {}), ...(changes.length ? { changes_ko: shownChanges(changes) } : {}) };
  if (!defaults.length) return { ...rest, ...counted, instruction: `${omitted}${APPROVAL_INSTRUCTION}` };
  return { ...rest, ...counted, defaults_ko: defaults, instruction: `${omitted}Show the summary in Korean together with every defaults_ko line verbatim under the heading "묻지 않고 정한 것" (${defaults.length} decision(s) made without asking the user; say the user may change any of them), then ask for approval and run \`node .harness/scripts/harness.mjs reply --text <verbatim> (--intent approve | --revise-text <verbatim> --revise-stage <stage-id>)\`. Valid stage ids are listed in \`revisable_stages\` of this result.` };
}

// E2E defect #9: the questions go out at most QUESTION_BATCH at a time, so one ask fits one AskUserQuestion call and stays
// small enough to read inline. Answers of a batch are stored as pending answers; the worker is relaunched with all of them
// only after the last batch is answered (the existing answer path).
const QUESTION_BATCH = 4;
function questionBatch(stageId, state, questions) {
  const answered = new Set(waitingQuestions(root, state, stageId)?.answered || []);
  const open = questions.filter((question) => !answered.has(question.question_id));
  const batch = open.slice(0, QUESTION_BATCH);
  const total = Math.ceil(questions.length / QUESTION_BATCH);
  const index = Math.min(total, Math.floor((questions.length - open.length) / QUESTION_BATCH) + 1);
  return {
    questions: compactQuestions(batch),
    batch: { index, total },
    instruction: batchInstruction(stageId, index, total, batch, false),
  };
}

// E2E 2026-12-08 finding 6: a fresh session that re-runs `next` with the user's answer as its turn text must pass that answer
// via reply instead of asking again; whether the turn answers the questions is the orchestrator's call, never the runner's.
const REPLY_CMD = `\`node .harness/scripts/harness.mjs reply --text <verbatim> (--intent recommended | --choices '[{"question_id":"<id>","text":"<the user's words for this question>"} or {"question_id":"<id>","option_id":"<id>"}]')\` (option_id only for an option the user picked; anything else they wrote is text, copied and not rephrased, and never replaced by the nearest option)`;
// What each stage decides, so that a request reaches the stage it is about and not the one whose question happens to be open. A user who opens
// a turn by asking for an earlier stage is not answering the open question. Every ask carries this, whichever way it was made.
const STAGE_DECIDES = {
  discover: 'interview of the user and stakeholder discussion (스테이크홀더 단계): what is wanted. A capability or goal that the product does not have yet starts here, whatever stage asks', requirements: 'requirements document: rules, exceptions and terms of what was already discussed',
  'tactical-design': 'event storming and domain model of the approved requirements, as they are', interface: 'technology, API, data and screen contracts', 'to-ticket': 'split into tickets', 'frontend-design-brief': 'look of the screens', 'tactical-code': 'code of the last ticket',
};
const reviseInstruction = (stages) => ` When the user's message of this turn asks for something else instead of answering (an earlier stage again, something new or changed, the questions checked again), show nothing and run \`node .harness/scripts/harness.mjs reply --revise-text <the whole message verbatim> --revise-stage <stage-id>\` now. <stage-id> is the stage the user names, else the earliest one that decides what changes; often not the stage that asks: ${stages.map((id) => `${id} = ${STAGE_DECIDES[id] ?? id}`).join('; ')}.`;
function batchInstruction(stageId, index, total, batch, shown) {
  const ids = batch.map((question) => question.question_id).join('\n');
  const same = (asked) => asked?.stage_id === stageId && asked?.batch?.index === index && (asked.questions || []).map((question) => question.question_id).join('\n') === ids;
  const last = readJson(lastReplyPath);
  const undeclared = last?.handled_as?.reason === 'no_choices_declared' && same(last.asked)
    ? ' The previous reply was not recorded because it declared no choices; the runner did not judge the user\'s words. Declare one choice per question with --choices.'
    : '';
  if (!shown) return `Show these questions in Korean (batch ${index} of ${total}; one AskUserQuestion call), then end the turn: the user has not seen them, so no earlier words answer them, a wish to stop here included, and no \`reply --text\` runs before the user answers. With the answer run ${REPLY_CMD} for this batch only.${undeclared}`;
  return `These questions (batch ${index} of ${total}) were already shown. If this turn's user message answers them, pass it now verbatim: run ${REPLY_CMD} for this batch only, declaring the option id of each question. Show the questions in Korean (one AskUserQuestion call) only when the user has not answered them.${undeclared}`;
}

// E2E 2026-12-08 finding 1 (ADR-016 D1/D7): before any workflow exists the runner owns the worktree choice. `next --request`
// asks it when linked worktrees carry the same request, recording the request with the ask so a fresh session's `reply`
// resolves it by option id; otherwise it composes directly. The orchestrator never composes or reads the answer's words.
const WORKTREE_CHOICE = 'WORKTREE_CHOICE';
const MAX_WORKTREE_OPTIONS = 3;

async function compose(request, planSetId, timing = null) {
  const caller = await callerConversation(root).catch(() => null);
  if (!caller?.sessionId) return recover('NO_WORKFLOW', 'The orchestrator session id is unknown, so the workflow cannot be composed.', 'Tell the user the workflow could not start; when they want to retry, run `node .harness/scripts/harness.mjs next`.');
  const script = join(dirname(fileURLToPath(import.meta.url)), 'harness-compose-workspace.mjs');
  const run = spawnSync(process.execPath, [script, '--root', root, '--plan-set-id', planSetId || 'workflow', '--request', request, '--orchestrator-provider', caller.provider || defaultRecoveryProvider, '--orchestrator-session-id', caller.sessionId, ...(timing === null ? [] : ['--timing', timing])], { cwd: root, encoding: 'utf8', env: process.env });
  let out = null;
  try { out = JSON.parse(run.stdout.trim().split('\n').pop()); } catch { /* not JSON */ }
  if (run.status !== 0 || !out?.workspace) return recover('COMPOSE_FAILED', (run.stderr || run.stdout || '').trim().slice(-2000));
  return workspaceDone(out.workspace, out.plan_set_id ?? planSetId ?? null);
}

const workspaceDone = (workspace, planSetId = null) => ({ kind: 'done', workspace, ...(planSetId ? { plan_set_id: planSetId } : {}), instruction: `Tell the user in Korean that the workflow is at ${workspace}; they continue it by starting the orchestrator with that directory as cwd (cd ${workspace}). Stop here.` });

async function startRequest(request, planSetId, timing = null) {
  const pending = readJson(pendingPath);
  if (pending?.code === WORKTREE_CHOICE) return timing !== null && pending.request === request ? ask({ ...pending, timing }) : { kind: 'ask', ...pending };
  const { inspectStartupState } = await import('../src/workflow/startup-state.mjs');
  const observed = await inspectStartupState({ workspaceRoot: root }).catch(() => null);
  const same = (observed?.linked_worktrees || []).filter((item) => !item.current && String(item.request ?? '').trim() === request.trim()).slice(0, MAX_WORKTREE_OPTIONS);
  if (!same.length) return compose(request, planSetId, timing);
  const worktrees = Object.fromEntries(same.map((item, index) => [`worktree-${index + 1}`, item.workspace_root]));
  return ask({
    stage_id: null, code: WORKTREE_CHOICE, request, plan_set_id: planSetId || null, ...(timing === null ? {} : { timing }),
    summary: '같은 요청으로 만든 workflow worktree가 이미 있습니다.',
    questions: [{ question_id: 'worktree-choice', title: '새 workflow를 시작할까요, 기존 worktree에서 이어갈까요?', options: [{ id: 'new', label: '새 workflow 시작' }, ...same.map((item, index) => ({ id: `worktree-${index + 1}`, label: `기존 worktree 이어가기: ${item.workspace_root}${item.current_stage ? ` (${item.current_stage})` : ''}` }))] }],
    worktrees,
    instruction: 'Show the question and options in Korean (one AskUserQuestion call), then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent <option id>`.',
  });
}

async function replyWorktreeChoice(asked, args) {
  const declared = replyOf(args);
  const choice = Array.isArray(declared.choices) ? declared.choices.find((item) => item?.question_id === 'worktree-choice')?.option_id : declared.intent;
  if (choice !== 'new' && !asked.worktrees?.[choice]) return recover('REPLY_INTENT_REQUIRED', `The worktree choice takes --intent new or one of ${Object.keys(asked.worktrees || {}).join(', ')}.`, 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent <option id>`.');
  writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: choice === 'new' ? 'compose' : 'existing_worktree', stage_id: null } });
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (choice === 'new') return compose(asked.request, asked.plan_set_id, asked.timing ?? null);
  const result = workspaceDone(asked.worktrees[choice]);
  return asked.timing ? { ...result, instruction: result.instruction + ` If the user explicitly requested timing ${asked.timing}, apply it from that worktree using next --timing ${asked.timing} --timing-only; this command did not change the existing worktree.` } : result;
}

// A capped stage resumes through takeover only after the user wrote since the cap (takeover-cap.mjs).
async function takeoverCapGate(stageId) {
  const cappedAt = readCapped(cappedPath)[stageId] ?? null;
  if (!cappedAt) return {};
  const said = await userSpokeSince({ root, since: cappedAt });
  const verdict = takeoverAllowed({ cappedAt, spoke: said.spoke, readable: said.readable });
  if (verdict.unverified) logFailureDetail(root, { code: 'TAKEOVER_CAP_UNVERIFIED', stage_id: stageId, summary: 'User transcript could not be judged; takeover of a capped stage proceeds.' });
  if (!verdict.allowed) return { refusal: { kind: 'recover', code: 'TAKEOVER_NEEDS_USER', stage_id: stageId, reason: `${stageId} already used its automatic retries and the user has not written since.`, next: TAKEOVER_NEEDS_USER_NEXT } };
  return {};
}

const hasSubmittedOutput = (executionId) => existsSync(join(io, 'runtime/executions', executionId, 'output.json'));

// Records an already submitted result through the normal finish gates without any follow-on launch (no next/afterFinish).
function finishSubmitted(stageId, executionId) {
  const keptLateQuestions = keptLateGapDecision(readJson(lastReplyPath), stageId, executionId);
  return native(['finish', '--execution-id', executionId, ...(keptLateQuestions ? ['--allow-late-questions', 'true'] : [])]);
}

function finishRefusalText(finished) {
  const refused = finishRefusalOf(finished) || finished.out || {};
  const detail = refused.error || refused.why || refused.errors_text || (refused.errors && JSON.stringify(refused.errors)) || refused.instruction || refused.message || finished.error || '';
  return `${refused.code || refused.status || 'FINISH_FAILED'}: ${detail}`.slice(0, 1500);
}

function resultRecorded(stageId, executionId, out) {
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  return { kind: 'paused', code: 'RESULT_RECORDED', stage_id: stageId, execution_id: executionId, result_status: out?.status ?? null, result_code: out?.code ?? null,
    instruction: 'The submitted result was recorded and nothing else was started. Tell the user this in Korean, and run `node .harness/scripts/harness.mjs next` only when the user asks to continue.' };
}

// The user asked to stop: record a submitted result, or cancel the running native stage without relaunching it; `next` then shows the
// cancelled-stage retry/stop ask.
async function pauseStage(caller = null) {
  const state = readState();
  const stageId = state?.current_stage;
  const entry = state?.stages?.[stageId];
  if (process.env.HARNESS_STAGE_EXECUTION_ID) return { kind: 'recover', code: 'WORKER_NOT_ORCHESTRATOR', reason: 'A worker conversation cannot pause the workflow.', next: 'Return the result to the orchestrator.' };
  if (!state) return { kind: 'paused', code: 'NOTHING_RUNNING', instruction: 'No workflow is active. Tell the user in Korean that nothing is running.' };
  const activeCaller = caller || await callerConversation(root);
  if (!activeCaller?.sessionId || activeCaller.sessionId !== state.orchestrator_session_id || activeCaller.provider !== (state.orchestrator_provider || defaultRecoveryProvider)) {
    return { kind: 'recover', code: 'PAUSE_NOT_OWNER', stage_id: stageId, reason: 'Only the conversation that owns this workflow may pause it; nothing was changed.', next: 'Run `node .harness/scripts/harness.mjs next` to inspect the workflow.' };
  }
  if (entry?.status !== 'running' || !entry.native_managed || !entry.execution_id) {
    return { kind: 'paused', code: 'NOTHING_RUNNING', stage_id: stageId || null, instruction: 'No stage is running, so nothing was changed. Tell the user in Korean that nothing is running.' };
  }
  // A submitted result is finished work: record it (finish only, so nothing is launched) instead of cancelling it away.
  let refusal = null;
  if (hasSubmittedOutput(entry.execution_id)) {
    const finished = finishSubmitted(stageId, entry.execution_id);
    if (finished.ok) return resultRecorded(stageId, entry.execution_id, finished.out);
    refusal = finishRefusalText(finished);
    logFailureDetail(root, { code: 'FINISH_FAILED', why: finished.error || refusal });
  }
  // A refused finish may already have closed the execution as failed; only a running one can be cancelled.
  if (readState()?.stages?.[stageId]?.status === 'running') {
    const run = native(['cancel', '--execution-id', entry.execution_id, '--reason', 'Paused by the user']);
    if (!run.ok) return { kind: 'recover', code: 'PAUSE_REFUSED', stage_id: stageId, execution_id: entry.execution_id, reason: [refusal && `Recording the submitted result was refused: ${refusal}`, run.error || 'The running stage could not be cancelled.'].filter(Boolean).join('\n'), next: 'Run `node .harness/scripts/harness.mjs next` to inspect the current run.' };
  }
  // Save the retry/stop ask so the next `next` shows it instead of relaunching the cancelled stage.
  cancelledStageAsk({ stage_id: stageId, status: 'cancelled', code: 'CANCELLED', summary: `사용자가 단계를 일시중지했습니다.${refusal ? ` 제출된 결과는 기록이 거부되었습니다: ${refusal}` : ''}`, artifacts: [] });
  const worker = entry.native_agent_id || null;
  return { kind: 'paused', stage_id: stageId, execution_id: entry.execution_id, worker, ...(refusal ? { refusal } : {}),
    instruction: `The stage is cancelled and will not be relaunched. ${worker ? `Stop the worker named in worker (${worker}) with the provider's interrupt or close tool. ` : ''}Tell the user in Korean that the stage is paused, then end the turn. Do not run \`node .harness/scripts/harness.mjs next\` until the user asks to continue; then \`next\` shows the cancelled-stage question (retry or stop) and the user's continue goes through \`reply --intent retry\`.` };
}

async function takeOver(cancelExecutionId, cancelCurrent = false, caller = null) {
  const state = readState();
  const stageId = state?.current_stage;
  const entry = state?.stages?.[stageId];
  const nextHint = 'Run `node .harness/scripts/harness.mjs next --take-over` after resolving the reason, or `node .harness/scripts/harness.mjs next` to inspect the current run.';
  // A recorded failure has already closed its execution; takeover applies only to interrupted claims.
  if (!cancelCurrent && !cancelExecutionId && !process.env.HARNESS_STAGE_EXECUTION_ID && entry?.status === 'failed' && ['EXECUTION_ERROR', 'ARTIFACT_WRITE_FAILED'].includes(entry.code)) {
    const activeCaller = caller || await callerConversation(root);
    if (activeCaller.provider !== (state.orchestrator_provider || defaultRecoveryProvider)) {
      return { kind: 'recover', code: 'FAILED_PROVIDER_TRANSFER_UNSUPPORTED', stage_id: stageId, execution_id: entry.execution_id,
        reason: `A recorded failure cannot be resumed from ${activeCaller.provider}; this workflow is owned by ${state.orchestrator_provider || defaultRecoveryProvider}.`,
        next: 'Return to the recorded provider and run `node .harness/scripts/harness.mjs next --take-over` there. The failed execution was not changed.' };
    }
    await rebindOrchestrator(activeCaller);
    const latest = readState();
    const current = latest?.stages?.[stageId];
    if (latest?.current_stage !== stageId || current?.execution_id !== entry.execution_id || current.status !== 'failed') return next();
    const gate = await takeoverCapGate(stageId);
    if (gate.refusal) return gate.refusal;
    return retryFailedResult(stageId, current, true);
  }
  if (process.env.HARNESS_STAGE_EXECUTION_ID || !entry?.native_managed ||
      !['running', 'failed'].includes(entry.status)) {
    return { kind: 'recover', code: 'TAKEOVER_UNAVAILABLE', reason: 'Run takeover from the main conversation in the worktree of an interrupted native stage.', next: nextHint };
  }
  const target = cancelCurrent ? entry.execution_id : cancelExecutionId;
  if ((cancelCurrent || target) && target !== entry.execution_id) {
    return { kind: 'recover', code: 'CANCEL_EXECUTION_MISMATCH', stage_id: stageId, execution_id: entry.execution_id,
      reason: 'The supplied execution ID does not match the current execution.',
      next: 'If the user asked to cancel the current unclaimed execution and start it again, run `node .harness/scripts/harness.mjs next --cancel-current` (it relaunches the stage). If the user asked only to stop, run `node .harness/scripts/harness.mjs next --pause`.' };
  }
  const capGate = await takeoverCapGate(stageId);
  if (capGate.refusal) return capGate.refusal;
  const run = native(['launch', '--stage-id', stageId, '--take-over', 'true', ...(target ? ['--cancel-execution', target] : [])]);
  if (run.ok && run.out.status === 'launched') {
    const repairs = readJson(repairsPath) || {};
    if (repairs[stageId]) { delete repairs[stageId]; writeJson(repairsPath, repairs); }
    clearCapped(cappedPath, stageId);
    return launched(run.out);
  }
  let failure;
  try { failure = JSON.parse(run.stderr.trim().split('\n').at(-1)); } catch { /* plain diagnostic */ }
  return {
    kind: 'recover', code: 'TAKEOVER_REFUSED', stage_id: stageId, execution_id: entry.execution_id,
    reason: failure?.why || failure?.error || run.error || 'The interrupted stage could not be relaunched.',
    next: cancelCurrent ? 'This command cancels only to start the stage again. When the user asked to cancel or stop it, or for another stage, run `node .harness/scripts/harness.mjs next --pause` now; it stops a stage whose worker is running too.' : nextHint,
  };
}

async function bindWorker(agentId) {
  const state = readState();
  const stageId = state?.current_stage;
  const entry = state?.stages?.[stageId];
  const caller = await callerConversation(root);
  const port = await loadRecoveryPort(state?.orchestrator_provider);
  const retry = 'Run `node .harness/scripts/harness.mjs next` to inspect the active execution.';
  let reason = null, unborn = false;
  // The start hook may have bound this worker first, under its thread id. It still needs its assignment.
  const boundAs = entry?.native_agent_id && entry.native_agent_id !== agentId ? entry.native_agent_id : null;
  if (entry?.status !== 'running') reason = `The current stage is ${entry?.status || 'missing'}, not running.`;
  else if (boundAs && !await port?.verifyClaimedWorker?.({ root, state, entry, agentId, boundAs })) reason = `The execution is already bound to ${entry.native_agent_id}.`;
  else if (!caller.sessionId) reason = 'The calling conversation could not be identified.';
  else if (caller.sessionId !== state.orchestrator_session_id) reason = 'The calling conversation does not own this execution.';
  else if (caller.provider !== state.orchestrator_provider) reason = `The calling provider ${caller.provider || 'unknown'} does not match the execution provider ${state.orchestrator_provider || 'unknown'}.`;
  else if (!await port?.verifyClaimedWorker?.({ root, state, entry, agentId })) { unborn = true; reason = `The worker ${agentId} is not verified as a direct child of this execution's conversation.`; }
  // A relay that bound the name before it started the worker stopped here and told the user that nothing could go on.
  if (reason) return { kind: 'recover', code: 'WORKER_BIND_REFUSED', reason, next: unborn ? 'When you did not start this worker yet, nothing is wrong: run `node .harness/scripts/harness.mjs next` now, start the worker it describes and bind the name you get back. Do not stop for the user.' : retry };
  const run = boundAs ? { ok: true, out: { receive_command: nativeReceiveCommand(entry.execution_id, boundAs) } } : native(['bind', '--execution-id', entry.execution_id, '--agent-id', agentId]);
  if (!run.ok) return { kind: 'recover', code: 'WORKER_BIND_FAILED', reason: run.error, next: retry };
  const assignmentPath = join(io, 'runtime/executions', entry.execution_id, 'assignment.md');
  if (!existsSync(assignmentPath)) return { kind: 'recover', code: 'WORKER_ASSIGNMENT_MISSING', reason: 'The worker assignment file is missing.', next: retry };
  return workerReturn({ stage_id: stageId, execution_id: entry.execution_id, agent_id: agentId,
    receive_command: run.out.receive_command,
    ...(existsSync(assignmentPath) ? { assignment_path: assignmentPath } : {}),
    instruction: 'A worker started with the whole `prompt` already has its assignment: send it nothing and wait. Otherwise send the exact assignment_path and receive_command to this worker. It must read the assignment file, submit one JSON result, then run node .harness/scripts/harness.mjs next.' });
}

async function next() {
  const state = readState();
  if (!state) {
    const pending = readJson(pendingPath);
    if (pending?.code === WORKTREE_CHOICE) return { kind: 'ask', ...pending };
    return recover('NO_WORKFLOW', `${statePath} does not exist.`, 'Run `node .harness/scripts/harness.mjs next --request <the user\'s verbatim request>`.');
  }
  // Resume a reopened addendum whose to-ticket launch never started: the old completed result is the base, not a result to approve.
  if (addendumResumable({ root, state })) return launch('to-ticket', ['--e2e-addendum', 'true']);
  if (state.status === 'completed') {
    let planSet = null;
    try { planSet = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
    if (addendumDue({ root, state, planSetId: planSet, nextReady: nextReadyTicketForRunner })) return launchE2EAddendum(planSet);
  }
  if (state.status === 'completed') return quickFixOutcome(state.current_stage, state.stages?.[state.current_stage], storedResultOf(state.stages?.[state.current_stage])) ?? { kind: 'done' };
  const stageId = state.current_stage;
  const entry = state.stages?.[stageId];
  if (stageId === FRONTEND_DESIGN_OWNER && entry?.status === 'failed') {
    const handoff = frontendDesignStep(state);
    if (handoff) return handoff;
  }
  if (entry?.status === 'failed' && ['EXECUTION_ERROR', 'ARTIFACT_WRITE_FAILED'].includes(entry.code)) return retryFailedResult(stageId, entry);
  if (entry?.status === 'running') {
    const executionId = entry.execution_id;
    const port = await loadRecoveryPort(state.orchestrator_provider);
    // A worker paused on a usage limit keeps its execution: continue the same worker, never launch a new one.
    const resumed = port?.resumePausedWorker ? await port.resumePausedWorker({ root, entry, stageId, parentSessionId: entry.native_agent_session_id || state.orchestrator_session_id }) : null;
    if (resumed) {
      const resume = { kind: 'resume', execution_id: executionId, stage_id: stageId, agent_id: resumed.agent_id, message: RESUME_MESSAGE,
        instruction: 'Continue the same worker: load the SendMessage tool if it is deferred (ToolSearch "select:SendMessage"), then SendMessage to agent_id with message. Wait for its completion notice, then run node .harness/scripts/harness.mjs next. Do not start a new worker.' };
      writeJson(join(io, 'runtime/orchestrator/next-resume.json'), { execution_id: executionId, agent_id: resumed.agent_id, at: new Date().toISOString() });
      return resume;
    }
    if (!entry.native_agent_id && port?.findUnboundWorker) {
      const agentId = await port.findUnboundWorker({ root, state, entry });
      if (agentId) {
        const bound = native(['bind', '--execution-id', executionId, '--agent-id', agentId]);
        if (!bound.ok) return recover('BIND_FAILED', bound.out?.message || bound.error);
        const assignmentPath = join(io, 'runtime/executions', executionId, 'assignment.md');
        if (!existsSync(assignmentPath) || !bound.out.receive_command) return recover('WORKER_ASSIGNMENT_MISSING', 'The bound worker assignment or receive command is missing.');
        // Started under the name its first message gives, it has its assignment: go on as with any bound worker.
        if (submitsItself(state.orchestrator_provider) && agentId === `/root/${codexTaskName(stageId, executionId)}`) return next();
        return workerReturn({ stage_id: stageId, execution_id: executionId, agent_id: agentId,
          assignment_path: assignmentPath, receive_command: bound.out.receive_command,
          instruction: 'Send the exact assignment_path and receive_command to this worker with followup_task, then wait and run next again.' });
      }
    }
    const hookError = hookErrorOf(executionId);
    if (hookError) {
      logFailureDetail(root, { code: 'HARNESS_DEFECT', stage_id: stageId, summary: hookError.error });
      return ask({ stage_id: stageId, code: 'GATE_REPAIR_EXHAUSTED', harness_defect: true, execution_id: executionId, failure_class: FAILURE_CLASS.USER_DECISION, summary: `Harness 내부 오류로 ${stageId} 단계의 결과를 처리하지 못했습니다. 단계 작업 문제가 아니라 Harness 결함이라 재시도하지 않고 멈췄습니다. 오류: ${hookError.error}`, questions: [{ question_id: 'gate-repair', title: '이 단계를 어떻게 할까요?', options: [{ id: 'retry', label: '다시 시도' }, { id: 'stop', label: '중단' }] }], instruction: 'Show the summary and both options in Korean, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent retry` or `node .harness/scripts/harness.mjs reply --text <verbatim> --intent stop`.' });
    }
    const executionDir = join(io, 'runtime/executions', executionId);
    const outputPath = join(executionDir, 'output.json');
    const retryPath = join(executionDir, 'gate-worker-retry.json');
    const retry = readJson(retryPath);
    if (retry && !existsSync(outputPath) && entry.native_agent_id === retry.agent_id) {
      return workerReturn({ stage_id: stageId, execution_id: executionId, agent_id: retry.agent_id,
        feedback_path: retry.feedback_path, receive_command: retry.receive_command,
        instruction: 'Resume this same worker with followup_task. It must read feedback_path, correct every gate finding, and submit a replacement result to receive_command. Wait for that worker and run next again.' });
    }
    if (existsSync(outputPath)) {
      // keep_asking is an explicit decision to accept the already-submitted late questions.
      // If the immediate finish in `reply` failed (for example on a validation bug), retain
      // that decision and retry the same finish on `next` instead of presenting the same ask.
      const previousReply = readJson(lastReplyPath);
      const keptLateQuestions = keptLateGapDecision(previousReply, stageId, executionId);
      const finished = native(['finish', '--execution-id', executionId, ...(keptLateQuestions ? ['--allow-late-questions', 'true'] : [])]);
      if (finished.ok && keptLateQuestions) {
        const pending = readJson(pendingPath);
        if (pending?.code === 'LATE_GAP_DECISION' && pending.execution_id === executionId) {
          try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
        }
      }
      if (!finished.ok && finished.out?.status === 'gate_error' && entry.native_agent_id?.startsWith('/root/') && finished.out.feedback_path) {
        const bound = native(['bind', '--execution-id', executionId, '--agent-id', entry.native_agent_id]);
        if (bound.ok && bound.out.receive_command) {
          const pendingRetry = { agent_id: entry.native_agent_id, feedback_path: finished.out.feedback_path,
            receive_command: bound.out.receive_command };
          writeJson(retryPath, pendingRetry);
          return workerReturn({ stage_id: stageId, execution_id: executionId, ...pendingRetry,
            instruction: 'Resume this same worker with followup_task. It must read feedback_path, correct every gate finding, and submit a replacement result to receive_command. Wait for that worker and run next again.' });
        }
      }
      if (!finished.ok && ['gate_error', 'repair_exhausted'].includes(finished.out?.status)) return relaunchAfterGate(stageId, executionId, finished.out);
      const refusal = finishRefusalOf(finished);
      // A submitted but invalid result cannot become valid by calling finish again. Close the
      // rejected execution and give the next worker the precise schema errors, with the same
      // bounded retry policy as other gate rejections. Keep the original output as evidence.
      if (!finished.ok && refusal?.code === 'FORMAT_ERROR') return relaunchAfterGate(stageId, executionId, { error: `FORMAT_ERROR: ${refusal.errors_text || JSON.stringify(refusal.errors || [])}` });
      if (!finished.ok && refusal?.code === 'LATE_QUESTIONS') {
        const refs = stageId === 'requirements' ? [...await highGapRefs({ root, executionId }).catch(() => new Set())] : [];
        const output = readJson(join(io, 'runtime/executions', executionId, 'output.json'));
        const questions = output?.result?.questions || [];
        const titles = refusal.late_questions?.late_titles || [];
        if (verifiedLateGapQuestions(questions, titles, new Set(refs))) {
          return ask({ stage_id: stageId, code: 'LATE_GAP_DECISION', execution_id: executionId, failure_class: FAILURE_CLASS.USER_DECISION, summary: `독립 검토에서 확인된 중요 미결정 사항의 추가 질문 예외를 이미 사용했습니다. 다음 질문을 계속 받으시겠습니까? ${titles.join('; ')}`, questions: [{ question_id: 'late-gap', title: '중요 미결정 사항의 질문을 계속 받을까요?', options: [{ id: 'keep_asking', label: '질문 계속 받기' }, { id: 'stop', label: '중단' }] }], instruction: 'Show the question and options in Korean; use reply --intent keep_asking or --intent stop after the user decides.' });
        }
        return relaunchAfterGate(stageId, executionId, { error: lateQuestionsWorkerFeedback(refusal.late_questions?.late_titles, refs), late_titles: refusal.late_questions?.late_titles });
      }
      // A worker-owned refusal the in-session repair did not clear relaunches the stage like a gate rejection, so the
      // per-stage cap ends in a user ask instead of an endless runner recover (E2E finding 15).
      if (!finished.ok && refusal?.code && WORKER_REPAIRABLE.has(refusal.code)) return relaunchAfterGate(stageId, executionId, { error: `${refusal.code}: ${refusal.error || refusal.why || 'finish refused the result'}` });
      if (!finished.ok) return recover('FINISH_FAILED', finished.out?.message || finished.error);
      return afterFinish(stageId, finished.out);
    }
    const current = readState();
    const bound = current?.stages?.[stageId];
    if (bound?.execution_id !== executionId || bound.status !== 'running') return next();
    if (bound.native_agent_id) {
      const nudgeWorker = async (why, lastMessage, firstTurn = false) => {
        if (!submitsItself(state.orchestrator_provider) || !bound.native_agent_id?.startsWith('/root/')) return null;
        const nudgesPath = join(executionDir, 'turn-ended-nudges.json');
        const { documentSignature } = await import('../src/workflow/stage-document-ownership.mjs');
        const record = firstTurn ? { total: 'first' } : turnEndedNudgeRecord(readJson(nudgesPath), documentSignature(root));
        const rebound = record ? native(['bind', '--execution-id', executionId, '--agent-id', bound.native_agent_id]) : null;
        if (!rebound?.out?.receive_command) return null;
        const feedbackPath = join(executionDir, `turn-ended-feedback-${record.total}.md`);
        if (firstTurn) {
          // The worker only answered its spawn turn: it never got the assignment, so this is no turn-ended nudge and is not counted.
          writeFileSync(feedbackPath, `Your assignment: ${join(executionDir, 'assignment.md')}\nRead it and start the stage. When done, submit the result with the receive_command.\n`);
          return workerReturn({ stage_id: stageId, execution_id: executionId, agent_id: bound.native_agent_id, feedback_path: feedbackPath,
            receive_command: rebound.out.receive_command,
            instruction: 'Send this worker its assignment with followup_task: it must read feedback_path (the assignment_path inside it), do the stage, and submit to receive_command. Wait for that worker and run next again.' });
        }
        let openWork = '';
        if (stageId === 'to-ticket') {
          const { openPlanWorkNote } = await import('../src/workflow/plan-open-work.mjs');
          openWork = await openPlanWorkNote({ root, planSetId: resolveCommandContext({ root }).plan_set_id }).catch(() => '');
        }
        writeFileSync(feedbackPath, `${turnEndedNudgeText({ lastMessage, why })}\nYour assignment: ${join(executionDir, 'assignment.md')}\n${openWork ? `\n${openWork}\n` : ''}`);
        writeJson(nudgesPath, record);
        rmSync(retryPath, { force: true }); // a stale gate retry must not shadow this nudge
        return workerReturn({ stage_id: stageId, execution_id: executionId, agent_id: bound.native_agent_id, feedback_path: feedbackPath,
          receive_command: rebound.out.receive_command,
          instruction: workerPort(state.orchestrator_provider).resume + ' Its turn ended without a result: it must read feedback_path, continue the stage, and submit to receive_command. Wait for that worker and run next again.' });
      };
      const failure = await port?.failedWorker({ root, state: current, entry: bound });
      if (failure) {
        const latest = readState();
        const active = latest?.stages?.[stageId];
        if (latest?.current_stage !== stageId || active?.execution_id !== executionId ||
            active.status !== 'running' || active.native_agent_id !== bound.native_agent_id ||
            existsSync(join(io, 'runtime/executions', executionId, 'output.json'))) return next();
        // A lost host is a stale running claim, not another failed worker attempt.
        // Takeover rechecks liveness and preserves the interrupted execution before relaunching.
        if (failure.abandoned) return takeOver();
        // The worker only ended its turn: it keeps its context, so it continues before a fresh worker replaces it.
        if (failure.turn_ended) {
          const nudged = await nudgeWorker('the last message is not one JSON object', failure.last_message, failure.first_turn === true);
          if (nudged) return nudged;
        }
        return repairWorker(stageId, bound, failure);
      }
      const worker = await port?.workerEndedOutcome?.({ root, parentSessionId: bound.native_agent_session_id || current.orchestrator_session_id, entry: bound });
      if (worker?.status === 'completed') {
        const received = native(['receive', '--execution-id', executionId, '--agent-id', bound.native_agent_id]);
        if (received.ok) return next();
        // The worker ended its turn without a valid result: receive cannot succeed on a later call, so retrying it only
        // loops. Close this attempt and relaunch the stage, counted like any worker that ended without a result.
        const why = String(received.out?.errors_text || received.out?.message || received.error || '');
        if (received.out?.status === 'format_error' || /"status":\s*"format_error"/.test(why)) {
          // Takeover reads this: the result left in the ended worker's transcript was rejected, so it is not one to receive.
          writeJson(join(executionDir, 'transcript-result-rejected.json'), { at: new Date().toISOString(), why: why.slice(0, 400) });
          const nudged = await nudgeWorker(why, worker.last_message);
          if (nudged) return nudged;
          return repairWorker(stageId, bound, { reason: `${stageId}'s worker ended its turn without a valid result: ${why.slice(0, 400)}`, feedback: turnEndedFeedback(worker.last_message) });
        }
        return recover('RECEIVE_FAILED', received.out?.message || received.error);
      }
      return { kind: 'wait', execution_id: executionId, stage_id: stageId, instruction: (workerPort(state.orchestrator_provider) ?? workerPort('codex')).wait };
    }
    const saved = readJson(nextLaunchPath(root, executionId));
    if (saved) return spawnOf(saved);
    if (state.orchestrator_provider !== 'codex') {
      // `start` claimed the stage but the process died before the launch was stored: the worker was never spawned, so rebuild its launch.
      const record = native(['spawn-record', '--execution-id', executionId]);
      if (record.ok && record.out?.status === 'launched') return launched(record.out);
      return recover('NO_WORKER', `${stageId} is running without a worker and was not launched by harness.mjs: ${record.error || 'no launch record'}`);
    }
    let input;
    try { input = await readExecutionInput({ root, execution_id: executionId }); }
    catch (error) { return recover('WORKER_INPUT_UNAVAILABLE', error.message); }
    const assignmentPath = join(io, 'runtime/executions', executionId, 'assignment.md');
    return workerReturn({ stage_id: stageId, execution_id: executionId, subagent_type: entry.agent_profile ?? input.context?.agent_profile ?? 'workflow_stage',
      model: entry.binding?.model ?? null, effort: entry.binding?.reasoning_effort ?? null,
      prompt: `harness-execution: ${executionId}`, input,
      ...(existsSync(assignmentPath) ? { assignment: readFileSync(assignmentPath, 'utf8') } : {}),
      ...(entry.native_agent_id ? { receive_command: native(['bind', '--execution-id', executionId, '--agent-id', entry.native_agent_id]).out?.receive_command ?? null } : {}),
      instruction: `Resume this existing stage from the supplied input. Do not launch a new execution. Submit the result to the receive_command returned by node .harness/scripts/harness.mjs next --bind-worker <your worker path>.` });
  }
  // E2E 2026-12-09 finding 17: an interface blocked on the frontend-design handoff is owned by the runner; a saved generic
  // unblock ask for it is re-derived here.
  const handoff = ['interface', FRONTEND_DESIGN_OWNER].includes(stageId) ? frontendDesignStep(state) : null;
  if (handoff) return handoff;
  const carriedLaunch = launchAfterCarriedApproval(state, stageId, entry);
  if (carriedLaunch) return carriedLaunch;
  const pending = readJson(pendingPath);
  if (pending?.batch && pending.stage_id === stageId) return { kind: 'ask', ...pending, instruction: batchInstruction(stageId, pending.batch.index, pending.batch.total, pending.questions || [], true) };
  // An older tactical-code worker could block solely on the now-optional E2E manifest. Recheck the full workspace
  // preflight and retry that ticket once; any other or repeated block still goes through the normal unblock question.
  if (stageId === 'tactical-code' && entry?.status === 'blocked' && entry.code === 'ENVIRONMENT_UNAVAILABLE'
      && pending?.stage_id === stageId && pending.unblock && !pending.questions?.length
      && pending.summary?.includes('project_preparation_required') && pending.summary.includes('.harness/agents/execution.json')) {
    const input = await readExecutionInput({ root, execution_id: entry.execution_id }).catch(() => null);
    const planId = input?.context?.plan_id, planSetId = input?.context?.plan_set_id;
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planId || '') && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '')) {
      const retryPath = sessionOutputPath(root, `runtime/orchestrator/preflight-retry-${planSetId}-${planId}.json`);
      if (!existsSync(retryPath)) {
        const probe = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-workspace-preflight.mjs'), '--workspace-root', root, '--for-implementation', '--json'], { cwd: root, encoding: 'utf8' });
        let checked;
        try { checked = JSON.parse(probe.stdout); } catch { checked = null; }
        if (canRetryLegacyPreflight({ stageId, entry, pending, input, alreadyRetried: false, probeStatus: probe.status, probe: checked })) {
          writeJson(retryPath, { previous_execution_id: entry.execution_id, checked_at: new Date().toISOString() });
          const retried = launch(stageId, ['--feedback', 'The implementation workspace preflight was rechecked and now passes. Recheck the current environment and continue the same ticket; report any remaining blocker.']);
          if (retried.kind === 'spawn') return retried;
        }
      }
    }
  }
  if (pending?.stage_id === stageId && !pending.questions?.length) {
    const recorded = storedResultOf(entry);
    const recovery = autonomousRecovery(stageId, entry, { ...pending, review_request: recorded.review_request }, pending.questions);
    if (recovery) return recovery;
    if (isInternalReviewRetry(stageId, entry, recorded, pending.questions)) return unresolvedInternalReview(stageId, entry, pending.summary);
    if (stageId === 'tactical-code' && entry?.status === 'waiting' && entry.code === 'IMPLEMENTATION_REVISION_REQUIRED') return incompleteTicketAsk(pending);
    if (entry?.status === 'cancelled') return cancelledStageAsk(pending);
  }
  // A retry ask saved before the result was seen does not name it; rebuild it once from the saved fields.
  if (pending?.code === 'STAGE_CANCELLED_RETRY' && pending.stage_id === stageId && entry?.status === 'cancelled' && entry.code === 'CANCELLED' && !String(pending.instruction || '').includes('retry records it first') && hasSubmittedOutput(entry.execution_id)) return cancelledStageAsk(pending);
  // A blocked ask saved before finding 11 carries the old approve instruction; re-derive it from the saved fields.
  // E2E 2026-12-09 finding 21: a saved unblock ask for a reopenable owner (saved before the fix) is cleared and the owner reopens.
  if (pending && (pending.unblock || isUnblockAsk(pending)) && !pending.reopen && pending.stage_id === stageId) {
    const reopened = reopenOwner(stageId, entry, storedResultOf(entry));
    if (['spawn', 'recover'].includes(reopened?.kind)) return reopened;
    if (reopened?.reopen) return ask(describeReopenAsk({ ...pending, questions: [], unblock: true, reopen: reopened.reopen, execution_id: entry?.execution_id, instruction: UNBLOCK_INSTRUCTION }, storedResultOf(entry)));
  }
  if (pending && isUnblockAsk(pending)) return { kind: 'ask', ...describeReopenAsk({ ...pending, unblock: true, instruction: UNBLOCK_INSTRUCTION }, storedResultOf(entry)) };
  if (pending?.code === 'REVIEW_REQUIRED' && !pending.questions?.length) return { kind: 'ask', ...pending, instruction: REVIEW_INSTRUCTION };
  if (pending) return { kind: 'ask', ...withRequirementsDefaults(pending, state) };
  if (quickFixNeedsFullFlow(stageId, entry)) return launch(PRE_SPEC_STAGES[0]);
  if (stageId === 'workflow-compose' || !stageId) {
    // Select the route from the originally recorded request, not the text of a later resume.
    const composeId = state.stages?.['workflow-compose']?.execution_id;
    const composed = composeId ? await readExecutionInput({ root, execution_id: composeId }).catch(() => null) : null;
    if (isQuickFixRequest(composed?.scope) && !state.stages?.[QUICK_FIX_STAGE]) return launch(QUICK_FIX_STAGE);
    return launch(PRE_SPEC_STAGES.find((id) => !isCurrentStage(state.stages?.[id])));
  }
  // ADR-016 D3c: tracker publication runs in-process after the user's recorded approval; the plan set id is the
  // worktree record's, the same source stage-input used for publication_drafts.
  if (stageId === 'to-ticket' && isCurrentStage(entry)) {
    let planSetId = null;
    try { planSetId = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
    const published = await publishAfterApproval({ root, state, planSetId: planSetId ?? state.stages?.['workflow-compose']?.plan_set_id });
    if (published?.kind === 'ask') return published; // not stored as pending: the next `next` retries publication
    if (published) return next();
  }
  // A frontend ticket stage is outside SEQUENCE: afterFinish routes it (frontendTicketStep) instead of restarting at discover.
  if (FRONTEND_TICKET_STAGES.includes(stageId) && isCurrentStage(entry)) return afterFinish(stageId, entry);
  // The last ticket is done and approved with nothing left to launch: run the completion check instead of asking again.
  // The final E2E is routed whatever it ended with (pass, product failure, test defect or blocked).
  if ((stageId === 'tactical-code' && isCurrentStage(entry)) || (stageId === 'e2e-test' && ['completed', 'blocked', 'failed', 'waiting'].includes(entry?.status) && !entry.stale)) {
    let planSet = null;
    try { planSet = resolveCommandContext({ root }).plan_set_id; } catch { /* not a linked worktree */ }
    const e2e = [E2E_CONFIRM, E2E_FAILED, 'E2E_BLOCKED'].includes(readJson(pendingPath)?.code) ? null : await finalE2ERoute({ root, state, planSetId: planSet, deps: { nextReady: nextReadyTicketForRunner, readyFrontend: readyFrontendTickets } });
    if (e2e?.kind === 'ask') { const { kind, ...pendingAsk } = e2e; return ask(pendingAsk); }
    if (e2e?.kind === 'addendum') return launchE2EAddendum(e2e.planSetId);
    if (e2e?.kind === 'recover') return recover(e2e.code, e2e.why, e2e.next);
    if (e2e?.kind === 'launch') { const started = launch(e2e.stage, e2e.args); if (e2e.round && started?.kind === 'spawn') countE2ERound(root, planSet); return started; }
  }
  if ((stageId === 'tactical-code' || stageId === 'e2e-test') && isCurrentStage(entry)) {
    const completion = await completeLastTicket({ root, state: { ...state, current_stage: 'tactical-code' }, pending: readJson(pendingPath), ask, recover, resolveCommandContext });
    if (completion) return completion;
  }
  const following = followingMain(stageId);
  // A finished stage that needs approval asks again until the following stage starts, even if the pending ask was lost.
  // For to-ticket, awaiting approval means its publication is not done.
  // E2E 2026-12-09 finding 22: a reopened stage whose following stage is stale (not yet re-run) awaits a new approval too.
  const followingEntry = state.stages?.[following];
  const followingPending = !followingEntry?.status || (Boolean(followingEntry.stale) && followingEntry.status !== 'running');
  const awaitsApproval = Boolean(designApprovalTarget(state.stages, stageId)) || (isCurrentStage(entry) && !continuesWithoutApproval(stageId) && (stageId === 'to-ticket' ? !publicationDone(state.stages) : stageId === 'discover' || followingPending)); // discover is current only until requirements starts again
  if (entry?.result_ref && (!isCurrentStage(entry) || awaitsApproval)) return afterFinish(stageId, entry);
  // The following stage starts only after the current one is completed/OK: an unfinished stage without a result (such as a
  // migrated pending merged stage) runs again instead of being skipped.
  if (entry && !isCurrentStage(entry)) return launch(stageId);
  if (following) return launch(following);
  if (!SEQUENCE.includes(stageId)) return recover('NO_FOLLOWING_STAGE', `Stage ${stageId} is outside the main stage order and the runner found no route after it.`, 'stop and report; do not claim the workflow is done');
  return { kind: 'done' };
}

// E2E 2026-12-09 finding 17: interface blocked/DEPENDENCY_INCOMPLETE waiting for the independent frontend-design workflow.
// The runner asks the user to apply UI (agree the core screens and flows) or hold it; once frontend-design-brief completed OK,
// interface resumes with 'frontend-design-brief completed'. Returns null when the handoff does not apply or the brief runs.
const FRONTEND_DESIGN_HANDOFF = 'FRONTEND_DESIGN_HANDOFF';
const FRONTEND_DESIGN_INSTRUCTION = 'Show the summary and the question in Korean and wait for the user; never answer or pick screens yourself. Then run `node .harness/scripts/harness.mjs reply --text <the user\'s verbatim answer> --intent ui_apply` when the user applies UI and named the core screens and flows (that text becomes the approval answer of the screen stage), `--intent ui_hold` when the user holds UI (no user-facing screens this run; no frontend-design-brief attempt is needed, interface records UI as not applied and completes the other sections), or `--intent stop` to pause.';
// Live state records no plan set on workflow-compose; the linked worktree names it.
function designPlanSetId(state) {
  try { const id = resolveCommandContext({ root }).plan_set_id; if (id) return id; } catch { /* not a linked worktree */ }
  return state?.stages?.['workflow-compose']?.plan_set_id;
}

// The frontend design runs before interface and to-ticket whenever it is missing or screen-relevant upstream content changed
// since it was made. The launch it replaced is remembered and replayed once the design completes.
function designFirst(stageId, extra) {
  const state = readState();
  const planSetId = designPlanSetId(state);
  const brief = state?.stages?.[FRONTEND_DESIGN_OWNER];
  if (!planSetId || !isCurrentStage(state.stages['tactical-design']) || brief?.status === 'running') return null;
  if (!existsSync(resolve(root, 'docs/specs', planSetId, 'tactical-design.md'))) return null;
  const record = readJson(designRecordPath);
  const made = record && (record.held || (isCurrentStage(brief) && record.execution_id === brief.execution_id));
  if (made && !frontendDesignChanges(record, frontendDesignSnapshot({ root, planSetId })).length) return null;
  writeJson(designRecordPath, { ...(record || { ids: null }), held: false, deferred: { stageId, extra } });
  return launch(FRONTEND_DESIGN_OWNER);
}

function resumeAfterDesign(state, record) {
  const planSetId = designPlanSetId(state);
  const current = frontendDesignSnapshot({ root, planSetId });
  const { stageId, extra } = record.deferred;
  const screens = frontendDesignScreenDiff(record.screens, current.screens);
  writeJson(designRecordPath, { ...record, cited: current.cited, screen_changes: screens, deferred: null });
  if (current.ui !== record.ui) {
    // Tickets and screens built from the earlier design are not current.
    const marked = ['to-ticket', 'frontend-implementation', 'frontend-visual-review'].filter((id) => isCurrentStage(state.stages[id]));
    for (const id of marked) state.stages[id] = { ...state.stages[id], stale: { owner_stage: FRONTEND_DESIGN_OWNER, blocked_stage: marked.at(-1), reopened_for: record.execution_id, rerun_order: [FRONTEND_DESIGN_OWNER, ...marked], marked_at: new Date().toISOString() } };
    if (marked.length) writeJson(statePath, state);
  }
  if (isCurrentStage(state.stages.interface) && current.ui_data !== record.ui_data) {
    return launch('interface', ['--feedback', 'The data the screens in ui.md need changed. ' + screenList(screens) + ' Update the API and data design to supply it; do not edit ui.md.'], { designChecked: true });
  }
  return launch(stageId, extra, { designChecked: true });
}

function frontendDesignStep(state) {
  const brief = state?.stages?.[FRONTEND_DESIGN_OWNER];
  const record = readJson(designRecordPath);
  if (record?.deferred && isCurrentStage(brief) && record.execution_id === brief.execution_id) return resumeAfterDesign(state, record);
  const iface = state?.stages?.interface;
  const stored = iface?.result_ref ? readJson(resolve(iface.result_session_directory || io, iface.result_ref)) : null;
  if (!awaitsFrontendDesign({ entry: iface, result: stored })) return null;
  if (brief?.status === 'running') return null;
  const result = stored?.result || stored || {};
  if (frontendDesignCompleted(state) && record?.blocked_execution_id === iface.execution_id) return launch('interface', ['--feedback', 'frontend-design-brief completed'], { designChecked: true });
  const briefEnded = ['failed', 'cancelled', 'completed'].includes(brief?.status);
  // interface hands a gap in the screen design back to this stage without asking; only a failed design attempt asks.
  if (!briefEnded || frontendDesignCompleted(state)) {
    writeJson(designRecordPath, { ...(record || { ids: null }), blocked_execution_id: iface.execution_id, deferred: { stageId: 'interface', extra: ['--feedback', 'frontend-design-brief completed'] } });
    return launch(FRONTEND_DESIGN_OWNER, result.summary && brief?.status === 'completed' ? ['--feedback', `interface needs this from ui.md: ${result.summary}`] : []);
  }
  return ask({
    stage_id: 'interface', status: 'blocked', code: FRONTEND_DESIGN_HANDOFF, brief_attempt_ended: briefEnded,
    summary: `interface 단계가 화면 설계를 기다립니다.${result.summary ? ` ${result.summary}` : ''} 이전 frontend-design-brief 시도는 ${brief.status} 상태로 끝났습니다.`,
    questions: [{ question_id: 'frontend-design-handoff', title: '이번 실행에서 UI를 적용할까요, 보류할까요?', options: [
      { id: 'ui_apply', label: 'UI 적용(핵심 화면·흐름을 말해 주세요)' },
      { id: 'ui_hold', label: 'UI 보류(화면 없이 진행)' },
    ] }],
    instruction: FRONTEND_DESIGN_INSTRUCTION,
  });
}

function replyFrontendDesign(asked, args) {
  const declared = replyOf(args);
  const intent = declared.intent === 'choices' && Array.isArray(declared.choices) ? declared.choices.find((item) => item?.question_id === 'frontend-design-handoff')?.option_id : declared.intent;
  if (!['ui_apply', 'ui_hold', 'stop'].includes(intent)) return recover('REPLY_INTENT_REQUIRED', 'This handoff takes --intent ui_apply, ui_hold or stop.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent ui_apply|ui_hold|stop`.');
  const state = readState();
  const briefStatus = state?.stages?.[FRONTEND_DESIGN_OWNER]?.status;
  // E2E 2026-12-09 finding 18: a hold needs no brief attempt; only a still running brief execution refuses the hold words.
  if (intent === 'ui_hold' && briefStatus === 'running') {
    writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'not_recorded', reason: 'hold_while_brief_running', stage_id: 'interface' } });
    return recover('REPLY_INTENT_REQUIRED', 'A frontend-design-brief execution is still running; the hold words are not passed to interface while it runs.', 'Run `node .harness/scripts/harness.mjs next` and wait for the brief execution to end (or cancel it), then ask the user again.');
  }
  writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: intent, stage_id: intent === 'ui_apply' ? FRONTEND_DESIGN_OWNER : 'interface' } });
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (intent === 'stop') return recover('STOPPED_BY_USER', 'interface stays blocked on the frontend-design handoff; the user paused the workflow.', 'Tell the user the workflow is paused; when they want to continue, run `node .harness/scripts/harness.mjs next`.');
  if (intent === 'ui_apply') return launch(FRONTEND_DESIGN_OWNER, ['--approval-answer', declared.text ?? '']);
  const planSetId = designPlanSetId(state);
  if (planSetId) writeJson(designRecordPath, { ...frontendDesignSnapshot({ root, planSetId }), held: true, execution_id: null, deferred: null });
  return launch('interface', ['--feedback', declared.text ?? ''], { designChecked: true });
}

const UNBLOCK_INSTRUCTION = 'Show the summary (the unblock condition) in Korean and wait for the user; then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent unblock` with the user\'s words on how it was resolved, or `node .harness/scripts/harness.mjs reply --text <verbatim> --intent stop` to pause.';
// E2E 2026-12-09 finding 21: blocked / DEPENDENCY_INCOMPLETE naming an earlier rewindable owner (not the frontend-design
// handoff) reopens that owner forward with --reopen-for. Returns a spawn, { reopen } on REOPEN_REFUSED, or null.
const storedResultOf = (entry) => {
  const stored = readJson(entry?.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  return stored?.result || stored || {};
};
function reopenOwner(stageId, entry, result) {
  if (entry?.status !== 'blocked' || entry.code !== 'DEPENDENCY_INCOMPLETE' || !entry.execution_id) return null;
  if (FRONTEND_TICKET_STAGES.includes(stageId)) return reopenFrontendBlock(stageId, entry, result);
  const named = result?.owner_stage;
  if (typeof named !== 'string' || !named) return null;
  let owner = canonicalStageId(named);
  if (owner === FRONTEND_DESIGN_OWNER || named === FRONTEND_DESIGN_OWNER) return null;
  const dependencyTicket = owner === 'tactical-code' && canonicalStageId(stageId) === owner;
  if (!dependencyTicket && !ownerStageChoices(canonicalStageId(stageId)).includes(owner)) return null;
  let reopenFor = entry.execution_id, deferredPlanSet = null;
  if (canonicalStageId(stageId) === 'tactical-code' && owner !== 'tactical-code' && !result?.owner_ticket) {
    // A handback accepted under an older rule is checked again: one the current rules reject reruns the ticket instead.
    const stale = staleDesignHandback(entry);
    if (stale) return launch('tactical-code', ['--plan', stale.planId, '--feedback', stale.feedback]);
    const deferral = deferDesignGap(entry, result, owner);
    if (deferral?.launch) return launch('tactical-code');
    if (deferral?.reopen) ({ owner, reopenFor, planSetId: deferredPlanSet } = deferral.reopen);
  }
  const run = native(['launch', '--stage-id', owner, '--reopen-for', reopenFor]);
  if (run.ok && run.out.status === 'launched' && deferredPlanSet) { try { clearDeferredGaps(root, deferredPlanSet); } catch { /* stale file is cleared when the owner completes */ } }
  if (run.ok && run.out.status === 'launched') return launched(run.out);
  // A refused prepare prints its explained error on the failed run, not on stdout.
  // E2E 2026-12-09 finding 26: a refusal quoting earlier gaps is longer than `error`'s 2000-character tail; parse the full stderr.
  const failed = run.out ?? (() => { try { return JSON.parse(String(run.stderr ?? run.error).trim()); } catch { return null; } })();
  const refused = failed?.code === 'REOPEN_REFUSED' ? failed : failed?.explained?.code === 'REOPEN_REFUSED' ? failed.explained : null;
  if (refused) return { reopen: { owner_stage: owner, why: refused.why ?? refused.error ?? null, user_decision: refused.user_decision ?? null } };
  // Another command held the state lock past the wait; the same call succeeds later and is not a user question.
  if ((failed?.explained?.code ?? failed?.code) === 'STATE_LOCKED') return recover('STATE_LOCKED', failed.why ?? failed.explained?.why, 'node .harness/scripts/harness.mjs next');
  if (!run.ok) logFailureDetail(root, { code: 'REOPEN_LAUNCH_FAILED', why: String(run.out?.message || run.error).slice(0, 500), next: 'unblock ask' });
  return null;
}
const FRONTEND_TICKET_STAGES = ['frontend-implementation', 'frontend-visual-review'];
const frontendRetriesPath = join(io, 'runtime/orchestrator/frontend-block-retries.json');
// Plan id, whether the blocked input carried provider_ticket_code, and whether the plan has provider code now; null on any failure.
function frontendBlockFacts(executionId) {
  try {
    const script = [
      'const [inputUrl, ticketsUrl, codeUrl, root, executionId] = process.argv.slice(1);',
      'const { findExecutionInput } = await import(inputUrl); const { ticketReadiness } = await import(ticketsUrl); const { providerTicketCode } = await import(codeUrl);',
      'const c = (await findExecutionInput(root, executionId))?.input?.context || {}; const planId = c.plan_id ?? c.plan_ids?.[0] ?? null;',
      'let now = false; if (planId && c.plan_set_id) { const readiness = await ticketReadiness({ root, planSetId: c.plan_set_id }); now = Object.keys(providerTicketCode({ root, planSetId: c.plan_set_id, planId, readiness })).length > 0; }',
      'process.stdout.write(JSON.stringify({ planId, hadCode: Boolean(c.provider_ticket_code && Object.keys(c.provider_ticket_code).length), codeNow: now }));',
    ].join('\n');
    const dir = '../src/workflow/';
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, ...['execution-input.mjs', 'tactical-tickets.mjs', 'provider-ticket-code.mjs'].map((f) => new URL(dir + f, import.meta.url).href), root, executionId], { cwd: root, encoding: 'utf8', timeout: 60000 });
    return child.status === 0 ? JSON.parse(child.stdout) : null;
  } catch { return null; }
}
// A frontend ticket stage blocked on a dependency: retry once with provider code, else reopen the named design owner for this ticket.
function reopenFrontendBlock(stageId, entry, result) {
  const facts = frontendBlockFacts(entry.execution_id);
  if (!facts?.planId) return null;
  const retries = readJson(frontendRetriesPath) || {};
  const key = `${stageId}:${facts.planId}`;
  const owners = ownerStageChoices('tactical-code');
  const decision = decideFrontendBlock({ result, blockedHadCode: facts.hadCode, codeNow: facts.codeNow, retried: Boolean(retries[key]), designOwners: owners, canonical: canonicalStageId, stageId, corrections: Number(retries[`correction:${facts.planId}`]) || 0 });
  if (!decision) return null;
  if (decision.kind === 'correct') {
    writeJson(frontendRetriesPath, { ...retries, [`correction:${facts.planId}`]: (Number(retries[`correction:${facts.planId}`]) || 0) + 1 });
    const gap = ((typeof result?.dependency_gap === 'string' && result.dependency_gap.trim()) || result?.summary || 'see the review result').slice(0, 4000);
    const resultPath = entry.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : 'not recorded';
    return launch('frontend-implementation', ['--plan', facts.planId, '--feedback', `The visual review of this ticket (execution ${entry.execution_id}) failed. Fix every BLOCKER and MAJOR finding (and the MINOR ones where cheap) in the code, then return; the visual review runs again. Findings: ${gap}. The full review result is ${resultPath}; read it for evidence paths.`]);
  }
  if (decision.kind === 'retry') {
    writeJson(frontendRetriesPath, { ...retries, [key]: entry.execution_id });
    const gap = (typeof result?.dependency_gap === 'string' && result.dependency_gap.trim()) || result?.summary || 'a dependency gap';
    return launch(stageId, ['--plan', facts.planId, '--feedback', `The previous run blocked on: ${gap}. This run's input now carries context.provider_ticket_code, the completed provider tickets' committed code, which is the contract where the API document leaves names or shapes open; return blocked only for what neither the documents nor that code fixes.`]);
  }
  const owner = decision.owner;
  let planSetId = null;
  try {
    planSetId = resolveCommandContext({ root }).plan_set_id ?? readState()?.stages?.['workflow-compose']?.plan_set_id;
    if (!planSetId) return null;
    const gap = (typeof result?.dependency_gap === 'string' && result.dependency_gap.trim()) || result?.summary || '';
    recordDeferredGap(root, planSetId, { plan_id: facts.planId, owner_stage: owner, gap, execution_id: entry.execution_id, result_ref: entry.result_ref, result_session_directory: entry.result_session_directory });
  } catch { return null; }
  const run = native(['launch', '--stage-id', owner, '--reopen-for', entry.execution_id]);
  if (run.ok && run.out.status === 'launched') { try { clearDeferredGaps(root, planSetId); } catch { /* cleared when the owner completes */ } return launched(run.out); }
  const failed = run.out ?? (() => { try { return JSON.parse(String(run.stderr ?? run.error).trim()); } catch { return null; } })();
  const refused = failed?.code === 'REOPEN_REFUSED' ? failed : failed?.explained?.code === 'REOPEN_REFUSED' ? failed.explained : null;
  if (refused) return { reopen: { owner_stage: owner, why: refused.why ?? refused.error ?? null, user_decision: refused.user_decision ?? null } };
  return null;
}
// Re-runs the current tactical-code handback check on a stored blocked result; null when it passes or cannot be checked.
function staleDesignHandback(entry) {
  try {
    const script = [
      'const [reopenUrl, runtimeUrl, root, executionId, resultPath] = process.argv.slice(1);',
      'const { ticketOwnerErrors } = await import(reopenUrl); const { readExecutionInput } = await import(runtimeUrl);',
      'const fs = await import("node:fs"); const input = await readExecutionInput({ root, execution_id: executionId });',
      'const stored = JSON.parse(fs.readFileSync(resultPath, "utf8")); const raw = { status: stored.status, code: stored.code, result: stored.result || stored };',
      'const errors = await ticketOwnerErrors({ root, input, raw });',
      'process.stdout.write(JSON.stringify({ plan_id: input.context?.plan_id ?? null, errors: errors || [] }));',
    ].join('\n');
    const resultPath = resolve(entry.result_session_directory || io, entry.result_ref);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, new URL('../src/workflow/stage-reopen.mjs', import.meta.url).href, new URL('../src/workflow/stage-runtime.mjs', import.meta.url).href, root, entry.execution_id, resultPath], { cwd: root, encoding: 'utf8', timeout: 120000 });
    if (child.status !== 0) return null;
    const { plan_id: planId, errors } = JSON.parse(child.stdout);
    if (!planId || !errors.length) return null;
    return { planId, feedback: `The previous run handed this ticket back to design, but the current Harness rules reject that handback: ${errors.map((error) => `${error.path}: ${error.expected}`).join(' | ')}` };
  } catch { return null; }
}
function reopenDeferredDesign() {
  try {
    const planSetId = resolveCommandContext({ root }).plan_set_id ?? readState()?.stages?.['workflow-compose']?.plan_set_id;
    const gaps = (planSetId ? readDeferredGaps(root)[planSetId] || [] : []).filter((item) => !staleDesignHandback(item));
    if (!gaps.length) return null;
    const order = ownerStageChoices('tactical-code');
    const earliest = gaps.map((item) => canonicalStageId(item.owner_stage)).filter((id) => order.includes(id)).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
    if (!earliest) return null;
    const first = gaps.find((item) => canonicalStageId(item.owner_stage) === earliest);
    const run = native(['launch', '--stage-id', earliest, '--reopen-for', first.execution_id]);
    if (!(run.ok && run.out.status === 'launched')) return null;
    try { clearDeferredGaps(root, planSetId); } catch { /* cleared when the owner completes */ }
    return launched(run.out);
  } catch { return null; }
}

// A design gap found by one ticket is deferred while another ticket can still be implemented; the owner is reopened once with
// every gap when none is startable. Any failure reading or writing the file keeps the immediate reopen (returns null).
function deferDesignGap(entry, result, owner) {
  try {
    const planSetId = resolveCommandContext({ root }).plan_set_id ?? readState()?.stages?.['workflow-compose']?.plan_set_id;
    const planId = planSetId ? planOfExecution(root, entry.execution_id) : null;
    if (!planId) return null;
    const gap = (typeof result?.dependency_gap === 'string' && result.dependency_gap.trim()) || result?.summary || '';
    const recorded = recordDeferredGap(root, planSetId, { plan_id: planId, owner_stage: owner, gap, execution_id: entry.execution_id, result_ref: entry.result_ref, result_session_directory: entry.result_session_directory });
    // A deferred handback the current rules reject (or whose ticket was completed since) is not carried to the owner.
    const gaps = recorded.filter((item) => item.execution_id === entry.execution_id || !staleDesignHandback(item));
    if (!gaps.length) return null;
    if (readyTicketOf(readState())) return { launch: true };
    const order = ownerStageChoices('tactical-code');
    const earliest = gaps.map((item) => canonicalStageId(item.owner_stage)).filter((id) => order.includes(id)).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] ?? owner;
    return { reopen: { owner: earliest, reopenFor: gaps[0].execution_id, planSetId } };
  } catch { return null; }
}
const isUnblockAsk = (ask) => !ask?.questions?.length && ask?.status === 'blocked';

function replyOf(args) {
  const value = (flag) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] ?? null : null; };
  let choices = value('--choices');
  try { choices = choices === null ? null : JSON.parse(choices); } catch { /* kept verbatim */ }
  return { text: value('--text') ?? value('--revise-text'), intent: value('--intent') ?? (choices !== null ? 'choices' : value('--revise-stage') ? 'revise' : null), choices, revise_stage: value('--revise-stage'), ...(value('--rerun') === 'true' ? { rerun: true } : {}) };
}

// `recommended` on a question batch means the recommended option of each question in that batch, not of every open question.
function batchAnswerArgs(asked, args) {
  const declared = replyOf(args);
  if (!asked?.batch || declared.intent !== 'recommended' || declared.revise_stage) return args;
  const choices = (asked.questions || []).map((question) => ({ question_id: question.question_id, option_id: (question.options || []).find((option) => option.recommended)?.id }));
  if (choices.some((choice) => !choice.option_id)) return args;
  return ['--text', declared.text, '--choices', JSON.stringify(choices)];
}

// E2E 2026-12-08 finding 5: --choices is an array [{question_id, option_id}] or an object map {question_id: option_id};
// anything else, or an id outside the pending ask, is a format error that leaves the pending ask untouched.
function checkedChoices(asked, args) {
  const at = args.indexOf('--choices');
  if (at < 0 || !Array.isArray(asked?.questions) || !asked.questions.length) return { args };
  const valid = asked.questions.map((q) => ({ question_id: q.question_id, option_ids: (q.options || []).map((o) => o?.id) }));
  const fail = (problem) => ({ error: { kind: 'format_error', code: 'CHOICES_INVALID', message: `--choices ${problem}. Expected a JSON array [{"question_id":"<id>","option_id":"<id>"} or {"question_id":"<id>","text":"<the user's words>"}] (or an object {"<question_id>":"<option_id>"}) using only the question ids and option ids of the pending ask below. The pending ask is unchanged; rerun \`node .harness/scripts/harness.mjs reply --text <verbatim> --choices '[{"question_id":"<id>","option_id":"<id>"}]'\`.`, expected: '[{"question_id":"<id>","option_id":"<id>"}]', valid } });
  let parsed;
  try { parsed = JSON.parse(args[at + 1] ?? ''); } catch { return fail('is not valid JSON'); }
  const list = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === 'object' && Object.values(parsed).every((v) => typeof v === 'string') ? Object.entries(parsed).map(([question_id, option_id]) => ({ question_id, option_id }))
    : null;
  // An entry is an option_id, the user's own words as text (an answer no option fits), or both; answer-text.mjs maps all three.
  const hasText = (c) => typeof c?.text === 'string' && c.text.trim() !== '';
  if (!list || !list.length || list.some((c) => !c || typeof c.question_id !== 'string' || (typeof c.option_id !== 'string' && !hasText(c)) || (c.option_id !== undefined && typeof c.option_id !== 'string'))) return fail('has the wrong shape (each entry needs an option_id, a text, or both)');
  for (const c of list) {
    const q = valid.find((v) => v.question_id === c.question_id);
    if (!q) return fail(`names unknown question_id ${JSON.stringify(c.question_id)}`);
    if (c.option_id !== undefined && !q.option_ids.includes(c.option_id)) return fail(`names unknown option_id ${JSON.stringify(c.option_id)} for question_id ${JSON.stringify(c.question_id)}`);
  }
  // The relay shortened what the user wrote, and once turned it into its opposite, which then became a requirement. Only the user's own words
  // are an answer: with several questions the part copied from the message, otherwise the whole message.
  const flat = (value) => String(value ?? '').replace(/\s+/g, ' ').trim(), message = flat(args[args.indexOf('--text') + 1]);
  const own = (text) => !args.includes('--text') || !message || (asked.questions.length > 1 && message.includes(flat(text))) ? text.trim() : args[args.indexOf('--text') + 1].trim();
  const out = [...args];
  // An option the relay named is its reading; the user's words go with it unless they are that option, because one was named that nobody picked.
  const picked = (question_id, option_id) => { const option = (asked.questions.find((q) => q.question_id === question_id)?.options || []).find((o) => o?.id === option_id); return [option?.id, option?.label].some((name) => flat(name) === message); };
  const entries = list.map(({ question_id, option_id, text }) => ({ question_id, ...(option_id !== undefined ? { option_id } : {}), ...(hasText({ text }) ? { text: own(text) } : option_id !== undefined && args.includes('--text') && message && !picked(question_id, option_id) ? { text: `사용자가 쓴 말 "${message}"` } : {}) }));
  // What the user said besides the answers (a correction, something new) belongs to no question and was lost; it goes with the last answer.
  const last = entries.findLast((entry) => entry.text);
  if (last && message && !entries.some((entry) => flat(entry.text).includes(message))) {
    const rest = flat(entries.reduce((left, entry) => (entry.text ? left.replace(flat(entry.text), ' ') : left), message));
    if (rest) last.text = `${last.text}\n(같은 메시지의 나머지: ${rest})`;
  }
  out[at + 1] = JSON.stringify(entries);
  return { args: out };
}

// The time the pending ask was issued: its asked_at, or the pending file's mtime for asks written before asked_at existed.
function askedAt(asked) {
  if (typeof asked?.asked_at === 'string' && Number.isFinite(Date.parse(asked.asked_at))) return asked.asked_at;
  try { return statSync(pendingPath).mtime.toISOString(); } catch { return '1970-01-01T00:00:00Z'; }
}

// A reply that relaunches a stage must be the user's reply to this ask, not an earlier reply reused. Authorship and timing only.
// Refuse only when the transcript was read and shows no such message (or the text/window is unusable); an unreadable transcript is accepted and recorded as unverified.
async function verifyUserReply(asked, declared, { what, gate, intents, code }) {
  const { inspectUserReply, describeReplySearch, summarizeReplySearch } = await import('../src/workflow/user-inputs.mjs');
  const { matched, search } = await inspectUserReply({ root, text: declared.text ?? '', since: askedAt(asked), allowPlainReply: true });
  const refused = !matched && (search?.outcome === 'no_matching_message' || search?.outcome === 'empty_answer' || search?.outcome === 'invalid_window');
  if (refused) return { refusal: recover('REPLY_NOT_FROM_USER', `The ${what} reply was not recorded and ${asked.stage_id} was not relaunched: ${summarizeReplySearch(search)}. ${describeReplySearch(search, { gate })}`, `Show the user the current summary in Korean, ask them again, then run \`node .harness/scripts/harness.mjs reply --text <their new reply, verbatim> --intent ${intents}\`. The pending ask is kept.`) };
  if (matched) return { verification: null };
  const verification = { unverified: true, outcome: search?.outcome ?? 'unknown' };
  logFailureDetail(root, { code, stage_id: asked.stage_id, why: `The transcript could not be read (${verification.outcome}); the ${what} was accepted unverified.` });
  return { verification };
}

function cancelledStageAsk(base) {
  const entry = readState()?.stages?.[base.stage_id];
  const submitted = entry?.status === 'cancelled' && entry.code === 'CANCELLED' && entry.execution_id && hasSubmittedOutput(entry.execution_id);
  const note = '제출된 결과가 남아 있습니다. 다시 실행을 선택하면 새 작업 없이 그 결과의 기록을 먼저 시도합니다.';
  if (submitted && !String(base.summary || '').includes(note)) base = { ...base, summary: `${base.summary ? `${base.summary} ` : ''}${note}` };
  return ask({ ...base, code: 'STAGE_CANCELLED_RETRY', questions: [{ question_id: 'cancelled-stage', title: '취소된 단계를 다시 실행할까요?', options: [{ id: 'retry', label: '다시 실행' }, { id: 'stop', label: '중단' }] }], instruction: submitted ? `${CANCELLED_INSTRUCTION} A submitted result exists: retry records it first and launches no worker unless the record is refused.` : CANCELLED_INSTRUCTION });
}

const CANCELLED_INSTRUCTION = 'This stage was cancelled; it cannot be approved. Show the summary in Korean, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent retry|stop`. retry relaunches the stage with its pending reopen context; stop keeps the workflow paused. When the user asks to change what this stage does, run `node .harness/scripts/harness.mjs reply --revise-text <verbatim> --revise-stage <this stage-id>` instead: it relaunches the stage with that request as its work.';

async function replyCancelledStage(asked, args) {
  const declared = replyOf(args);
  const entry = readState()?.stages?.[asked.stage_id];
  // A revision of the cancelled stage itself relaunches it as a user revision, so the request reaches the worker as its work.
  const revision = declared.intent === 'revise' && declared.revise_stage === asked.stage_id && typeof declared.text === 'string' && declared.text.trim();
  const intent = declared.intent === 'choices' ? declared.choices?.find((choice) => choice.question_id === 'cancelled-stage')?.option_id
    : revision ? 'retry' : declared.intent;
  if (!['retry', 'stop'].includes(intent)) return recover('REPLY_INTENT_REQUIRED', 'A cancelled stage takes --intent retry or --intent stop; approve is not available.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent retry|stop`.');
  let verification = null;
  if (intent === 'retry') {
    const checked = await verifyUserReply(asked, declared, { what: 'retry', gate: `${asked.stage_id} was cancelled and the user was asked`, intents: 'retry|stop', code: 'RETRY_REPLY_UNVERIFIED' });
    if (checked.refusal) return checked.refusal;
    verification = checked.verification;
  }
  writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: intent, stage_id: asked.stage_id, ...(verification ? { verification } : {}) } });
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (intent === 'stop') return recover('STOPPED_BY_USER', `${asked.stage_id} stays cancelled; the user paused the workflow.`, 'Tell the user the workflow is paused; when they want to continue, run `node .harness/scripts/harness.mjs next`.');
  // A stage that takes revisions relaunches as one; any other stage is retried with the request as its feedback.
  const target = revision ? resolveRevision(root, declared.text, asked.stage_id, { rerun: declared.rerun === true }) : null;
  if (target?.args) return launch(asked.stage_id, target.args.slice(2));
  // Retrying a cancelled execution that had submitted records that work first. A revision wants changed work instead.
  let refusal = null;
  if (!revision && entry?.status === 'cancelled' && entry.code === 'CANCELLED' && entry.execution_id && hasSubmittedOutput(entry.execution_id)) {
    const restored = native(['restore-submitted', '--execution-id', entry.execution_id]);
    if (restored.ok) {
      const finished = finishSubmitted(asked.stage_id, entry.execution_id);
      if (finished.ok) return resultRecorded(asked.stage_id, entry.execution_id, finished.out);
      refusal = finishRefusalText(finished);
      if (readState()?.stages?.[asked.stage_id]?.status === 'running') {
        const run = native(['cancel', '--execution-id', entry.execution_id, '--reason', 'The submitted result was refused']);
        if (!run.ok) return recover('FINISH_FAILED', run.out?.message || run.error);
      }
    } else refusal = finishRefusalText(restored);
  }
  const original = givenFeedback(entry?.execution_id);
  const feedback = `${typeof original === 'string' && original ? `${original}\n\n` : ''}${refusal ? `The previous execution's submitted result could not be recorded: ${refusal}\n\n` : ''}The previous execution was cancelled. The user asked to retry: ${saidByUser(declared.text)}`;
  return launch(asked.stage_id, ['--feedback', feedback]);
}

// The user asks to change which screens there are or what they must show.
async function reviseFrontendDesign(rawArgs) {
  const declared = replyOf(rawArgs);
  const state = readState(), entry = state?.stages?.[FRONTEND_DESIGN_OWNER];
  if (!entry?.execution_id || !String(declared.text || '').trim()) return recover('REVISION_REFUSED', 'There are no screens to revise, or the user\'s words are missing.', 'Run `node .harness/scripts/harness.mjs next`.');
  const running = Object.entries(state.stages).find(([, item]) => item?.status === 'running')?.[0];
  if (running) return recover('REVISION_REFUSED', `${running} is still running.`, 'Wait until it ends or cancel it at the user\'s request, then pass the same words again.');
  const asked = { stage_id: FRONTEND_DESIGN_OWNER, asked_at: entry.finished_at || entry.updated_at };
  const checked = await verifyUserReply(asked, declared, { what: 'revision', gate: `${FRONTEND_DESIGN_OWNER} finished`, intents: 'revise', code: 'REVISION_REPLY_UNVERIFIED' });
  if (checked.refusal) return checked.refusal;
  writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'revise', stage_id: FRONTEND_DESIGN_OWNER, ...(checked.verification ? { verification: checked.verification } : {}) } });
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  return launch(FRONTEND_DESIGN_OWNER, ['--feedback', declared.text]);
}

async function reply(rawArgs) {
  let asked = readJson(pendingPath);
  const words = rawArgs.findIndex((arg) => arg === '--text' || arg === '--revise-text') + 1;
  // An answer in the user's own words is taken from the conversation: a relay that wrote a summary into --text changed what was meant.
  const free = rawArgs.includes('--revise-text') ? asked : asked?.questions?.length && rawArgs.includes('--text') && rawArgs.includes('--choices');
  const own = (free ? await userMessages({ root, since: askedAt(asked) }).catch(() => null) : null) || (asked && words && typeof rawArgs[words] === 'string' ? await userWording({ root, text: rawArgs[words], since: askedAt(asked) }).catch(() => null) : null);
  if (own) rawArgs = rawArgs.with(words, own);
  // A revision of another stage is not an answer to a cancelled stage's retry question: it takes the path a revision with no ask takes.
  const cancelledAsk = asked?.code === 'STAGE_CANCELLED_RETRY' || (asked?.code === 'CANCELLED' && readState()?.stages?.[asked.stage_id]?.status === 'cancelled');
  // Nor is it an answer to the open questions of the stage that asks: refused here, a request for an earlier stage had nowhere to go.
  const elsewhere = asked && rawArgs.includes('--revise-text') && rawArgs.includes('--revise-stage') ? replyOf(rawArgs).revise_stage : null;
  const reviseElsewhere = Boolean(elsewhere) && elsewhere !== asked.stage_id && (cancelledAsk || (asked.code === 'USER_DECISION_REQUIRED' && elsewhere !== FRONTEND_DESIGN_OWNER && revisableStageIds(root).includes(elsewhere)));
  if (reviseElsewhere) asked = null;
  if (asked?.code === 'REVIEW_REQUIRED' && !asked.questions?.length && rawArgs.includes('--intent') && rawArgs[rawArgs.indexOf('--intent') + 1] === 'approve') return { kind: 'recover', code: 'REVIEW_UNRESOLVED', reason: 'An unresolved internal review cannot be approved as a completed design.', next: 'Run `node .harness/scripts/harness.mjs next --review` to inspect the review.' };
  if (!asked && !rawArgs.includes('--revise-text')) return { kind: 'recover', code: 'ANSWER_FAILED', reason: 'There is no pending question for this reply. The user\'s text was not recorded as an answer.', next: 'Run `node .harness/scripts/harness.mjs next` to inspect the current execution. For a user-requested change to a finished stage use the existing `reply --revise-text` path.' };
  // A reply is an explicit user response to the persisted pending ask. Do not inspect historical transcript wording here:
  // transcript ingestion can lag the current turn, and repeated short answers (for example "중단") are valid.
  // A reply carries the user's words once: --text with choices/intent, or --revise-text for a change to a finished stage. Both together, or a
  // revision while questions are open, reached `answer` as an opaque usage error; say what to run instead.
  if (rawArgs.includes('--text') && rawArgs.includes('--revise-text')) return recover('REPLY_FLAGS_CONFLICT', 'The reply was not recorded: --text and --revise-text were both passed.', 'Pass the user\'s words once. To change a finished stage, run only `node .harness/scripts/harness.mjs reply --revise-text <words> --revise-stage <stage>` (no --text). To answer the pending question, run only `node .harness/scripts/harness.mjs reply --text <words> --choices \'[{"question_id":"<id>","text":"<the user\'s words for that question>"}]\'` (an option_id may be given together with text).');
  if (rawArgs.includes('--revise-text') && replyOf(rawArgs).revise_stage === FRONTEND_DESIGN_OWNER && (cancelledAsk || !asked?.questions?.length)) return reviseFrontendDesign(rawArgs);
  if (cancelledAsk && !reviseElsewhere) return replyCancelledStage(asked, rawArgs);
  // Words that change the asking stage itself withdraw its questions: the relaunch asks again whatever is still open.
  if (rawArgs.includes('--revise-text') && asked?.questions?.length && !(asked.code === 'USER_DECISION_REQUIRED' && replyOf(rawArgs).revise_stage === asked.stage_id)) return recover('REPLY_REVISE_WITH_OPEN_QUESTIONS', 'The reply was not recorded: --revise-text changes a finished stage, but this ask still has open questions.', `Words about the questions themselves or about the result behind them (check them again, leave some out, change that result) go to the stage that asks: \`node .harness/scripts/harness.mjs reply --revise-text <words> --revise-stage ${asked.stage_id}\`. It takes its questions back and asks again what is still open. Otherwise answer the open questions: ` + '`node .harness/scripts/harness.mjs reply --text <words> --choices \'[{"question_id":"<id>","option_id":"<id>"} or {"question_id":"<id>","text":"<the user\'s words>"}]\'` with one entry per question.');
  const checked = asked?.code === WORKTREE_CHOICE ? { args: rawArgs } : checkedChoices(asked, rawArgs);
  if (checked.error) return checked.error;
  const args = checked.args;
  if (asked?.code === WORKTREE_CHOICE) return replyWorktreeChoice(asked, args);
  if (asked?.code === FRONTEND_DESIGN_HANDOFF) return replyFrontendDesign(asked, args);
  if (asked?.code === 'LATE_GAP_DECISION') {
    const reply = replyOf(args);
    const intent = reply.intent === 'choices' ? reply.choices?.find((choice) => choice.question_id === 'late-gap')?.option_id : reply.intent;
    if (intent !== 'keep_asking' && intent !== 'stop') return recover('REPLY_INTENT_REQUIRED', 'This decision takes --intent keep_asking or --intent stop.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent keep_asking|stop`.');
    writeLastReply({ at: new Date().toISOString(), asked, reply: replyOf(args), handled_as: { status: intent, stage_id: asked.stage_id } });
    if (intent === 'stop') { try { writeFileSync(pendingPath, 'null\n'); } catch {} return recover('STOPPED_BY_USER', 'The user paused before the additional questions.', 'Tell the user the workflow is paused.'); }
    const finished = native(['finish', '--execution-id', asked.execution_id, '--allow-late-questions', 'true']);
    if (!finished.ok) return recover('FINISH_FAILED', finished.out?.message || finished.error);
    try { writeFileSync(pendingPath, 'null\n'); } catch {}
    return afterFinish(asked.stage_id, finished.out);
  }
  // A generic unblock ask saved for the frontend-design handoff is never relaunched as-is; the runner's handoff ask is returned.
  if (asked?.stage_id === 'interface' && asked.code === 'DEPENDENCY_INCOMPLETE') { const handoff = frontendDesignStep(readState()); if (handoff) return handoff; }
  if (asked?.code === 'INCOMPLETE_TICKET_RETRY') {
    const reply = replyOf(args);
    const intent = reply.intent === 'choices' ? reply.choices?.find((choice) => choice.question_id === 'incomplete-ticket')?.option_id : reply.intent;
    if (!['retry', 'stop'].includes(intent)) return recover('REPLY_INTENT_REQUIRED', 'Choose retry or stop.');
    writeLastReply({ at: new Date().toISOString(), asked, reply, handled_as: { status: intent, stage_id: asked.stage_id } });
    if (intent === 'stop') return recover('STOPPED_BY_USER', 'The incomplete ticket remains paused.');
    const attempts = readJson(autonomousRecoveryPath) || {};
    const entry = readState()?.stages?.[asked.stage_id];
    delete attempts[`${asked.stage_id}:IMPLEMENTATION_REVISION_REQUIRED`];
    { const planId = entry?.execution_id ? planOfExecution(root, entry.execution_id) : null; if (planId) delete attempts[`tactical-code:IMPLEMENTATION_REVISION_REQUIRED:${planId}`]; }
    writeJson(autonomousRecoveryPath, attempts);
    return autonomousRecovery(asked.stage_id, entry, asked, []) || recover('LAUNCH_FAILED', 'The incomplete ticket could not be relaunched.');
  }
  if (asked?.code === 'INTERNAL_REVIEW_RETRY') {
    const reply = replyOf(args);
    const intent = reply.intent === 'choices' ? reply.choices?.find((choice) => choice.question_id === 'internal-review')?.option_id : reply.intent;
    if (!['retry', 'stop'].includes(intent)) return recover('REPLY_INTENT_REQUIRED', 'Choose retry or stop.');
    writeLastReply({ at: new Date().toISOString(), asked, reply, handled_as: { status: intent, stage_id: asked.stage_id } });
    if (intent === 'stop') return recover('STOPPED_BY_USER', 'The independent review remains paused.');
    const attempts = readJson(autonomousRecoveryPath) || {}, entry = readState()?.stages?.[asked.stage_id];
    for (const key of Object.keys(attempts)) if (key === `${asked.stage_id}:REVIEW_REQUIRED` || key.startsWith(`${asked.stage_id}:REVIEW_REQUIRED:`)) delete attempts[key];
    writeJson(autonomousRecoveryPath, attempts);
    return autonomousRecovery(asked.stage_id, entry, { ...asked, review_request: storedResultOf(entry).review_request }, []) || recover('LAUNCH_FAILED', 'The independent review could not be relaunched.');
  }
  if ([E2E_CONFIRM, E2E_FAILED, 'E2E_BLOCKED'].includes(asked?.code)) {
    const declared = replyOf(args);
    const intent = declared.intent === 'choices' ? declared.choices?.[0]?.option_id : declared.intent;
    if (!['run', 'retry', 'fix', 'stop'].includes(intent) || (intent === 'fix' && asked.code !== 'E2E_BLOCKED')) return recover('REPLY_INTENT_REQUIRED', 'This decision takes --intent run, retry, fix (only after an E2E block) or stop.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent <run|retry|fix|stop>`.');
    writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: intent, stage_id: asked.stage_id } });
    try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
    if (intent === 'stop') return recover('STOPPED_BY_USER', 'The user stopped the final E2E route.', 'Tell the user the workflow is paused; when they want to continue, run `node .harness/scripts/harness.mjs next`.');
    if (asked.code === E2E_CONFIRM) recordE2EConfirmation(root, asked.plan_set_id); else if (asked.code === E2E_FAILED) resetE2ERounds(root, asked.plan_set_id); else if (intent === 'retry') markE2ERetry(root, asked.plan_set_id); else if (intent === 'fix') markE2EFix(root, asked.plan_set_id, declared.text);
    return next();
  }
  if (asked?.code === 'GATE_REPAIR_EXHAUSTED') {
    const intent = replyOf(args).intent;
    if (intent !== 'retry' && intent !== 'stop') return recover('REPLY_INTENT_REQUIRED', 'This decision takes --intent retry or --intent stop.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent retry|stop`.');
    writeLastReply({ at: new Date().toISOString(), asked, reply: replyOf(args), handled_as: { status: intent, stage_id: asked.stage_id } });
    try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
    const repairs = readJson(gateRepairsPath) || {};
    if (intent === 'retry') { acknowledgeHookError(asked.execution_id); writeJson(gateRepairsPath, { ...repairs, [asked.stage_id]: 0 }); clearGateLast(asked.stage_id); return next(); }
    if (readState()?.stages?.[asked.stage_id]?.status === 'running') native(['fail', '--execution-id', asked.execution_id, '--reason', 'user stopped after gate repair exhausted']);
    return recover('STOPPED_BY_USER', `${asked.stage_id} was stopped by the user after repeated gate rejections.`, 'Tell the user the workflow is paused; when they want to continue, run `node .harness/scripts/harness.mjs next`.');
  }
  // An ask written before finding 11 has no unblock flag; a questionless non-environment block is the same ask.
  if (asked?.unblock || isUnblockAsk(asked)) {
    const declared = replyOf(args);
    if (declared.intent !== 'unblock' && declared.intent !== 'stop') return recover('REPLY_INTENT_REQUIRED', 'This blocked stage takes --intent unblock or --intent stop.', 'Ask the user again, then run `node .harness/scripts/harness.mjs reply --text <verbatim> --intent unblock|stop`.');
    // An unblock relaunches the stage, so it must be the user's reply to this ask, not an earlier reply reused. Authorship and timing only; stop is always safe.
    // Refuse only when the transcript was read and shows no such message (or the text/window is unusable); an unreadable transcript is accepted and recorded as unverified.
    let verification = null;
    if (declared.intent === 'unblock') {
      const checked = await verifyUserReply(asked, declared, { what: 'unblock', gate: `${asked.stage_id} blocked and asked the user`, intents: 'unblock|stop', code: 'UNBLOCK_REPLY_UNVERIFIED' });
      if (checked.refusal) return checked.refusal;
      verification = checked.verification;
    }
    writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: declared.intent, stage_id: asked.stage_id, ...(verification ? { verification } : {}) } });
    try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
    if (declared.intent === 'stop') return recover('STOPPED_BY_USER', `${asked.stage_id} stays blocked; the user paused the workflow.`, 'Tell the user the workflow is paused; when they want to continue, run `node .harness/scripts/harness.mjs next`.');
    // E2E 2026-12-09 finding 21: unblock on a refused or legacy owner handback reopens the owner, not the blocked stage.
    const current = readState();
    const blockedEntry = current?.stages?.[asked.stage_id];
    if (asked.reopen?.owner_stage && blockedEntry?.execution_id) {
      const run = native(['launch', '--stage-id', asked.reopen.owner_stage, '--reopen-for', blockedEntry.execution_id, '--allow-repeated-reopen', 'true', ...(declared.text?.trim() ? ['--feedback', declared.text] : [])]);
      if (run.ok && run.out.status === 'launched') return launched(run.out);
      return recover('LAUNCH_FAILED', run.out?.why || run.out?.message || run.out?.error || run.error || `${asked.reopen.owner_stage} could not be reopened.`);
    }
    if (!asked.reopen && current?.current_stage === asked.stage_id) {
      const reopened = reopenOwner(asked.stage_id, blockedEntry, storedResultOf(blockedEntry));
      if (['spawn', 'recover'].includes(reopened?.kind)) return reopened;
      if (reopened?.reopen) return ask(describeReopenAsk({ ...asked, questions: [], unblock: true, reopen: reopened.reopen, execution_id: blockedEntry.execution_id, instruction: UNBLOCK_INSTRUCTION }, storedResultOf(blockedEntry)));
    }
    return launch(asked.stage_id, ['--feedback', declared.rerun ? RERUN_FEEDBACK : `The user resolved the block (${asked.code}): ${saidByUser(declared.text)}`]);
  }
  const declared = replyOf(args);
  if (asked?.batch && (asked.questions || []).length > 1 && declared.choices === null && !declared.revise_stage && declared.intent !== 'recommended') {
    writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'not_recorded', reason: 'no_choices_declared', stage_id: asked.stage_id ?? null } });
    return recover('CHOICES_REQUIRED', 'The reply was not recorded: this batch has several questions and no --choices were declared. The runner did not judge the user\'s words.', `Declare one choice per question of the pending ask: run ${REPLY_CMD} with the same verbatim text.`);
  }
  // A final E2E runner's question is a decision on how the implementation changes: the answer goes to the correction, not to another e2e-test run.
  if (asked?.stage_id === 'e2e-test' && (asked.questions || []).length && !declared.revise_stage) {
    const planSetId = resolveCommandContext({ root }).plan_set_id ?? readState()?.stages?.['workflow-compose']?.plan_set_id;
    if (finalE2EActive(root, planSetId)) {
      writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'fix', stage_id: asked.stage_id } });
      try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
      markE2EFix(root, planSetId, e2eDecisionFeedback(declared.text, asked.questions, declared.choices));
      return next();
    }
  }
  // Native answer launches the approved next stage itself. The screen design goes first, and the deferred launch
  // carries the approval arguments, so the approval is verified and recorded when that stage starts.
  if (replyOf(args).intent === 'approve') {
    const target = resolveReplyTarget(root, declared.text, { intent: 'approve' });
    const [, stageId, ...extra] = target.args || [];
    // A screen revision accepted while interface was cancelled or never finished: interface is next, not to-ticket.
    const current = readState();
    if (asked?.stage_id === FRONTEND_DESIGN_OWNER && [undefined, 'to-ticket'].includes(stageId) && frontendDesignCompleted(current) && !isCurrentStage(current.stages.interface)) {
      const accepted = await verifyUserReply(asked, declared, { what: 'approval', gate: `${FRONTEND_DESIGN_OWNER} finished`, intents: 'approve', code: 'APPROVAL_REPLY_UNVERIFIED' });
      if (accepted.refusal) return accepted.refusal;
      const started = launch('interface');
      writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'launched', stage_id: started.stage_id ?? 'interface', ...(accepted.verification ? { verification: accepted.verification } : {}) } });
      if (started.kind === 'spawn') { try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ } }
      return started;
    }
    const diverted = ['interface', 'to-ticket'].includes(stageId) ? designFirst(stageId, extra) : null;
    if (diverted) {
      writeLastReply({ at: new Date().toISOString(), asked, reply: declared, handled_as: { status: 'launched', stage_id: diverted.stage_id } });
      try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
      return diverted;
    }
  }
  const run = native(['answer', ...batchAnswerArgs(asked, args)]);
  writeLastReply({ at: new Date().toISOString(), asked, reply: replyOf(args), handled_as: run.ok ? { status: run.out.status ?? null, stage_id: run.out.stage_id ?? asked?.stage_id ?? null } : { status: 'rejected', reason: String(run.out?.message || run.refusal || run.error).slice(0, 900) } });
  if (!run.ok && asked?.stage_id === 'interface' && replyOf(args).intent === 'approve') {
    let failure;
    try { failure = JSON.parse(String(run.stderr || '').trim()); } catch { /* preserve the original refusal */ }
    if (failure?.code === 'DESIGN_NOT_FROZEN') {
      const rerun = launch('interface', ['--feedback', REVALIDATION_FEEDBACK]);
      if (rerun.kind === 'spawn') { try { writeFileSync(pendingPath, 'null\n'); } catch {} }
      return rerun;
    }
  }
  if (!run.ok) {
    // Not "ask the user again": the user answered; the same ask comes back once with their words (reofferRejectedReply).
    const again = asked ? reofferRejectedReply({ kind: 'ask', ...asked }) : null;
    if (again?.user_message !== undefined) return again;
    return recover('ANSWER_FAILED', run.out?.message || run.error, 'Ask the user again or run `node .harness/scripts/harness.mjs next`.');
  }
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (run.out.status === 'launched') {
    // The user's answer starts a new round: the stage's automatic worker and gate retry counts begin again.
    const answered = run.out.stage_id ?? asked?.stage_id;
    for (const path of [repairsPath, gateRepairsPath]) {
      const repairs = readJson(path);
      if (answered && repairs?.[answered]) { delete repairs[answered]; writeJson(path, repairs); }
      if (answered) clearCapped(cappedPath, answered);
      if (answered) clearGateLast(answered);
    }
    return launched(run.out);
  }
  return next();
}

// E2E 2026-12-08 finding 2 (ADR-016 D7): a fresh session receives the user's answer as its turn text and passes it to
// `next --request`. Text equal (trimmed) to the id or label of an option the runner itself issued in a single-question
// pending ask is that reply; any other text returns the pending ask with the text so the orchestrator maps it to `reply`
// instead of asking the same question again.
async function pendingRequest(text) {
  const asked = readJson(pendingPath);
  if (!asked) return null;
  const state = readState(), entry = state?.stages?.[asked.stage_id];
  if (state?.current_stage === asked.stage_id && isInternalReviewRetry(asked.stage_id, entry, storedResultOf(entry), asked.questions)) return next();
  const said = String(text).trim();
  const questions = asked.questions || [];
  const option = questions.length === 1 ? (questions[0].options || []).filter((item) => item?.id === said || String(item?.label ?? '').trim() === said) : [];
  if (option.length === 1) return reply(['--text', text, '--choices', JSON.stringify([{ question_id: questions[0].question_id, option_id: option[0].id }])]);
  return { kind: 'ask', ...asked, user_message: text, reply_required: true, instruction: `This turn's text came while this ask is pending: do not ask it again. When it answers the ask, map user_message to the options and run \`node .harness/scripts/harness.mjs reply --text <user_message verbatim> (--intent <option id|approve|recommended> | --choices '[{"question_id":"<id>","option_id":"<id>"}]')\`.` };
}

// The user may answer before the ask was shown, for example approve a finished stage they already read. Their words come with the ask.
function withRequest(result, text) {
  if (result?.kind !== 'ask' || result.user_message !== undefined || !String(text).trim()) return result;
  return { ...result, user_message: text, instruction: `${result.instruction ?? ''} user_message is what the user wrote this turn, before this ask was shown. When it already answers the ask (for example it approves the finished stage), do not ask again: pass it now with the reply command.`.trim() };
}

// A recover never asks the orchestrator for a tool its lock forbids (ADR-016 D9): its next is harness.mjs next|reply only.
function guardRecover(result) {
  if (result?.kind !== 'recover') return result;
  const allowed = /harness\.mjs (next|reply)\b/.test(String(result.next)) && !/SendMessage|harness-native-stage|feedback_path|--feedback/.test(String(result.next));
  return allowed ? result : { ...result, next: 'Tell the user what went wrong in Korean; when they want to continue, run `node .harness/scripts/harness.mjs next`.' };
}

try {
  const [command, ...rawArgs] = process.argv.slice(2);
  let timing;
  try { timing = command === 'next' ? parseWorkflowTimingOptions(rawArgs) : { args: rawArgs, mode: null, timingOnly: false }; }
  catch (error) { process.stderr.write(error.message + '\n'); process.exit(2); }
  const { args } = timing;
  if (command === 'next') { try { await restoreWorktreeGuidance(root); } catch { /* best effort */ } }
  const endDispatch = command === 'next' ? startWorkflowSpan(root, 'next_to_spawn') : null;
  if (command === '--help' || (['next', 'reply'].includes(command) && args.length === 1 && args[0] === '--help')) {
    process.stdout.write(`${command === '--help' ? `${HELP.next}\n\n${HELP.reply}` : HELP[command]}\n`);
    process.exit(0);
  }
  let result;
  const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] ?? null : null; };
  // Never advance an existing workflow on behalf of its previous owner when the current
  // conversation cannot be identified. Stage workers use their own execution context.
  const caller = Boolean(readState()) && !process.env.HARNESS_STAGE_EXECUTION_ID && ['next', 'reply'].includes(command)
    ? await callerConversation(root).catch(() => null) : undefined;
  const workerCaller = caller?.sessionId && await (await loadRecoveryPort(caller.provider))?.isWorkerConversation?.({ root, sessionId: caller.sessionId });
  const owned = caller?.sessionId ? readState() : null;
  const ownerProvider = owned?.orchestrator_provider || defaultRecoveryProvider;
  const foreign = owned && caller.provider !== ownerProvider;
  const active = owned?.stages?.[owned.current_stage];
  const ordinaryAdvance = command === 'reply' || command === 'next' && (args.length === 0 || Boolean(flag('--request')));
  if (command === 'next' && args.length === 1 && args[0] === '--review') result = reviewDetails();
  else if (caller === null || (caller && !caller.sessionId)) result = { kind: 'recover', code: 'SESSION_UNVERIFIED', reason: 'The current conversation could not be identified; workflow state was not changed.', next: 'Run `node .harness/scripts/harness.mjs next` from a verified orchestrator conversation in this worktree.' };
  else if (workerCaller) result = { kind: 'recover', code: 'WORKER_NOT_ORCHESTRATOR', reason: 'A worker conversation cannot take ownership or advance the workflow.', next: 'Return the result to the orchestrator; it must run `node .harness/scripts/harness.mjs next`.' };
  else if (timing.mode !== null && process.env.HARNESS_STAGE_EXECUTION_ID) result = { kind: 'recover', code: 'WORKER_NOT_ORCHESTRATOR', reason: 'Stage workers cannot change workflow timing.', next: 'Only the user-directed orchestrator may set timing with `node .harness/scripts/harness.mjs next --timing on|off --timing-only`.' };
  else if (timing.timingOnly) {
    if (!caller?.sessionId || !readState()) result = { kind: 'recover', code: 'TIMING_REQUIRES_WORKFLOW', reason: 'Timing-only changes require a verified conversation in an active workflow worktree.', next: 'Enter the workflow worktree, then run `node .harness/scripts/harness.mjs next --timing on|off --timing-only`.' };
    else {
      const { resolveExecutionWorkspace } = await import('../src/workflow/worktrees.mjs');
      await resolveExecutionWorkspace(root);
      result = { kind: 'timing', timing: setWorkflowTimingPreference(root, timing.mode), instruction: 'Report the changed timing preference to the user. This did not continue the workflow, record an answer, or launch a worker.' };
    }
  }
  else if (timing.mode !== null && readState()) result = { kind: 'recover', code: 'TIMING_REQUIRES_ONLY', reason: 'Changing timing in an existing worktree does not answer a pending workflow question.', next: 'Use `node .harness/scripts/harness.mjs next --timing on|off --timing-only` without --request.' };
  else if (foreign && ordinaryAdvance) result = { kind: 'recover', code: 'TAKEOVER_REQUIRED', stage_id: owned.current_stage,
    reason: `This workflow is owned by ${ownerProvider}; it was not advanced from ${caller.provider}.`,
    next: active?.status === 'running' ? 'If the user explicitly requested takeover, run `node .harness/scripts/harness.mjs next --take-over`.'
      : 'Return to the recorded provider and run `node .harness/scripts/harness.mjs next`. If the user explicitly asked to continue here, run `node .harness/scripts/harness.mjs next --transfer-owner`.' };
  else if (command === 'next' && args.length === 2 && args[0] === '--bind-worker' && /^\/root\/[a-zA-Z0-9_-]+$/.test(args[1])) result = await bindWorker(args[1]);
  else if (command === 'next' && args.length === 2 && args[0] === '--cancel-execution' && /^[a-z0-9-]+$/.test(args[1])) result = await takeOver(args[1], false, caller);
  else if (command === 'next' && args.length === 1 && args[0] === '--pause') result = await pauseStage(caller);
  else if (command === 'next' && args.length === 1 && args[0] === '--cancel-current') result = await takeOver(null, true, caller);
  else if (command === 'next' && args.length === 1 && args[0] === '--transfer-owner') {
    const moved = await (await import('../src/workflow/execution-state.mjs')).transferWorkflowController({ root, caller });
    result = moved.transferred ? await next() : { kind: 'recover', code: moved.code, reason: moved.reason,
      next: moved.code === 'TRANSFER_NOT_NEEDED' ? 'Run `node .harness/scripts/harness.mjs next` instead.'
        : 'If a stage worker is running, finish or cancel it in the owning provider, then retry; otherwise report the reason.' };
  }
  else if (command === 'next' && args.length === 1 && args[0] === '--take-over') result = await takeOver(null, false, caller);
  else if (command === 'next' && args.length === 0) { await rebindOrchestrator(caller); result = reofferRejectedReply(await next()); }
  else if (command === 'next' && flag('--request')) { await rebindOrchestrator(caller); result = (timing.mode === null ? await pendingRequest(flag('--request')) : null) ?? (readState() ? withRequest(await next(), flag('--request')) : await startRequest(flag('--request'), flag('--plan-set-id'), timing.mode)); }
  else if (command === 'reply' && (args.includes('--text') || args.includes('--revise-text'))) { await rebindOrchestrator(caller); result = await reply(args); }
  else { process.stderr.write(`${USAGE}\n`); process.exit(2); }
  if (result?.kind === 'ask') { const revisable_stages = revisableStageIds(root); if (revisable_stages.length) result = { ...result, ...(result.instruction ? { instruction: (result.user_message === undefined ? `${result.instruction}${reviseInstruction(revisable_stages)}` : `user_message is not taken up yet; only one more command does that, so run it in this turn and report nothing before.${reviseInstruction(revisable_stages)} That needs no answer to the question of this ask, also when it is about a cancelled or finished stage: do not show the question. Only when user_message is an answer to that question, this holds instead: ${result.instruction}`) } : {}), revisable_stages }; }
  const unread = result?.kind === 'ask' && result.user_message !== undefined;
  result = { ...guardRecover(result), conversation: shortWhileWorking(result.kind, conversation({ forNext: command === 'next' })), capabilities: result.kind === 'done' && result.workspace ? orchestratorCapabilities(result.workspace) : orchestratorCapabilities(root, readState()) };
  // What became of an earlier message reads like the fate of this one.
  if (unread) { const { last_reply, handled_as, ...asked } = result.conversation ?? {}; result = { ...result, conversation: asked }; }
  // What to do stands before the long parts: a caller that limits the output loses its middle.
  if (result.instruction) result = { kind: result.kind, instruction: result.instruction, ...result };
  if (result.kind === 'spawn') endDispatch?.({ execution_id: result.execution_id, stage: result.stage_id });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const failure = error.code === 'TICKET_READINESS_FAILED'
    ? { kind: 'recover', code: error.code, reason: error.message, next: 'Resolve the tracker readiness error, then run `node .harness/scripts/harness.mjs next`.' }
    : isProgrammingError(error) ? (logFailureDetail(root, { code: 'HARNESS_DEFECT', summary: `${error.name}: ${error.message}`, stack: String(error.stack || '').split('\n').slice(0, 5) }), harnessDefectAsk(error))
    : recover('INTERNAL', error.message);
  process.stdout.write(`${JSON.stringify(failure)}\n`);
  process.exit(1);
}
