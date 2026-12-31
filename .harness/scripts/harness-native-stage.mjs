#!/usr/bin/env node
import { hookWasDown } from '../../.harness/src/workflow/hook-liveness.mjs';
import { completedPlanIds, removeTicketReceipts } from '../src/workflow/ticket-batch.mjs';
import { withFix } from '../src/workflow/gate-error.mjs';
import { constants, existsSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { assertWorkspaceTarget } from '../../.harness/src/eval/case-workspace.mjs';
import { spawnSync } from 'node:child_process';
import { QUICK_FIX_STAGE, assertQuickFixTestEvidence, isQuickFixRequest, quickFixResultErrors } from '../../.harness/src/workflow/quick-fix.mjs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliSession } from '../../.harness/src/workflow/cli-session.mjs';
import { resolveCommandContext } from '../../.harness/src/workflow/cli-context.mjs';
import { executionInputAbsolutePath } from '../../.harness/src/workflow/execution-input.mjs';
import { recordExecutionState } from '../../.harness/src/workflow/execution-state.mjs';
import { readExecutionInput, readSkillSessionJson, resolveAgentSandbox, resolveSkillBinding, stageAgentProfile, resolveWorkflowStage, validateSkillInput } from '../../.harness/src/workflow/stage-runtime.mjs';
import { sessionOutputPath, stageExecutionPaths } from '../../.harness/src/workflow/session-output.mjs';
import { persistAuthoredBatch, rollbackStageDocumentWrite, stageDocumentBatch, stageDocumentDrafts, unownedDraftInstruction, unownedStageDrafts, writeStageDocumentBatch } from '../../.harness/src/workflow/stage-documents.mjs';
import { snapshotStageDocuments, unownedStageChanges, quickFixWorkspaceSnapshot } from '../../.harness/src/workflow/stage-document-ownership.mjs';
import { claimsModelBindingUnavailable, inputMissingErrors, modelBindingErrors, ownSectionErrors, unstartedErrors, validateOutputFormat, workerCancelErrors, writeOutputSchema } from '../../.harness/src/workflow/output-schema.mjs';
import { disallowedRevisionErrors } from '../../.harness/src/workflow/revision-codes.mjs';
import { writeImplementationCheckpoint } from '../../.harness/src/workflow/stage-checkpoint.mjs';
import { legacyMergedStages, mergedStageId, preSpecOrderViolation, tacticalImplementationOrderViolation, stageCovers } from '../../.harness/src/workflow/worktree-stages.mjs';
import { callerConversation, isOrchestratorConversation, orchestratorOf, workerEndedOutcome } from '../../.harness/src/workflow/worker-outcome.mjs';
import { submitsItself } from '../../.harness/src/providers/worker-port.mjs';
import { receiveAgentMatches, CODEX_RESEND, CODEX_WAIT, TAKEOVER_FEEDBACK, codexTaskName, contextCommand, launchCommand, compactFinished, workerHandBack, priorRequirementsApproval, carriedRequirementsApproval, compactStarted, extractVerbose, foreignRunningStage, formatErrorResult, gateErrorResult, launchAttemptDirectory, launchChildError, launchResult, compactPrepared, nativeCommand, nativeReceiveCommand, outputMissingResult, receiveRecoveryError, takeoverStep, writeError } from '../../.harness/src/workflow/stage-cli.mjs';
// A submission with the result fields flattened beside the envelope is unambiguous when no `result` exists and every
// other key is a property of the schema's `result` object: wrap it instead of refusing for format alone.
function wrapFlatSubmission(text, schema) {
  let value;
  try { value = JSON.parse(text); } catch { return text; }
  const resultSchema = schema?.properties?.result;
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'result' in value || !schema?.required?.includes('result') || !resultSchema?.properties) return text;
  const envelope = ['schema_version', 'skill', 'status', 'code'];
  const rest = Object.keys(value).filter((key) => !envelope.includes(key));
  if (!rest.length || !rest.every((key) => key in resultSchema.properties)) return text;
  const result = Object.fromEntries(rest.map((key) => [key, value[key]]));
  for (const key of envelope) if (key in resultSchema.properties && key in value) result[key] = value[key];
  const wrapped = Object.fromEntries(envelope.filter((key) => key in value).map((key) => [key, value[key]]));
  return JSON.stringify({ ...wrapped, result });
}

// A runner-launched execution finished by its own worker returns only the hand-back; harness.mjs sets HARNESS_RUNNER_FINISH.
const handBack = (root, finished) => (!process.env.HARNESS_RUNNER_FINISH && existsSync(nextLaunchPath(root, finished.execution_id)) ? workerHandBack(finished) : finished);
import { nextLaunchPath } from '../src/workflow/claude-stage-dispatch.mjs';
import { withIssueQuestions } from '../src/stakeholders/issue-questions.mjs';
import { clipRejection, executionRejectionCount } from '../src/workflow/gate-rejection-clip.mjs';

// What the error output needs to know about this call.
const errorContext = { script: 'native-stage', action: undefined, executionId: undefined, stageId: undefined, root: undefined };

const PROCESS_EVIDENCE_LIMIT = 64 * 1024;
const SPAWN_REFUSALS = new Set(['E2BIG', 'EACCES', 'ENOENT', 'ENOTDIR', 'EPERM']);
const validExecutionId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id);

// A worker may report MODEL_BINDING_UNAVAILABLE only after a spawn_agent call failed in its own thread. Unreadable evidence fails open.
async function unverifiedBindingErrors({ root, state, current, binding, value }) {
  if (!claimsModelBindingUnavailable(value) || !current.native_agent_id) return null;
  try {
    const { loadRecoveryPort } = await import('../../.harness/src/providers/workflow-recovery.mjs');
    const port = await loadRecoveryPort(binding.provider);
    const failed = port?.spawnAgentFailed ? await port.spawnAgentFailed({ root, state: state.state || state, entry: current }) : null;
    return failed === false ? modelBindingErrors() : null;
  } catch { return null; }
}

async function prepareRequirementsDraft({ root, paths, input, requirementsPath }) {
  if (typeof requirementsPath !== 'string' || isAbsolute(requirementsPath) || requirementsPath.split(/[\\/]/).includes('..')) {
    throw new Error('Invalid canonical requirements document path');
  }
  const draftRoot = input.context.document_draft_root || join(paths.directory, 'document-drafts', 'workspace');
  const draftPath = input.context.requirements_draft_path || join(draftRoot, requirementsPath);
  const existingDraft = await lstat(draftPath).then((info) => info.isFile() && !info.isSymbolicLink(), (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!existingDraft) {
    const previousRoot = input.context?.previous_document_draft_root;
    const source = previousRoot ? join(previousRoot, requirementsPath) : join(root, requirementsPath);
    const sourceInfo = await lstat(source).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink()) throw new Error(`Requirements draft source is missing or invalid: ${source}`);
    await mkdir(dirname(draftPath), { recursive: true });
    await copyFile(source, draftPath);
  }
  return { root: draftRoot, path: draftPath };
}

const reviewedDocuments = (skill) => ['to-ticket', 'sync-contracts'].includes(skill);
const reviewScope = (skill, planSetId) => `${skill === 'to-ticket' ? 'plan' : 'contracts'}-${planSetId}`;

async function printClaudeReviewHandoff({ root, input, planSetId, current }) {
  const { inspectActiveReviewAttempt } = await import('../../.harness/src/workflow/review-attempts.mjs');
  let attempt;
  try { attempt = await inspectActiveReviewAttempt({ root, scope: reviewScope(input.skill, planSetId) }); }
  catch (error) { if (error.message === 'No active review attempt') return false; throw error; }
  const id = input.execution_id;
  if (attempt.admission_execution_id && attempt.admission_execution_id !== id || attempt.native_review && attempt.native_review.execution_id !== id) {
    throw new Error('The active independent review belongs to a different stage execution');
  }
  const review = { attempt_id: attempt.attempt_id, agent_profile: input.skill === 'to-ticket' ? 'plan_reviewer' : 'contract_reviewer',
    ...(attempt.admission_ref ? { reviewer_input_ref: attempt.admission_ref } : {}) };
  const native = attempt.native_review;
  const status = native ? native.stopped ? 'review_record_required' : 'review_running' : 'review_dispatch_required';
  process.stdout.write(`${JSON.stringify({ status, execution_id: id, agent_id: current.native_agent_id, review,
    ...(native?.agent_id ? { reviewer_agent_id: native.agent_id } : {}), next: nativeCommand('finish', id) })}\n`);
  return true;
}

async function archiveRejectedSubmission(root, paths, id) {
  const backup = sessionOutputPath(root, `runtime/executions/${id}/document-drafts/rejected-result-${randomUUID()}.json`);
  await rename(paths.files.raw, backup);
}

function lastJson(text) {
  const output = String(text || '').trimEnd();
  try {
    const parsed = JSON.parse(output.slice(output.lastIndexOf('\n') + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function runStageCommand(command, { cwd, env, phase } = {}) {
  const startedAt = new Date().toISOString();
  let child;
  try {
    child = spawnSync(command[0], command.slice(1), { cwd, env, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) { child = { error }; }
  const stream = (output) => Buffer.isBuffer(output) ? output : Buffer.from(output || '');
  const stdout = stream(child.stdout), stderr = stream(child.stderr);
  const metadata = {
    schema_version: 1,
    // Launch arguments can include user answers and feedback. The command identity is sufficient for diagnosis.
    command: phase ? command.slice(0, 2) : command,
    ...(phase ? { phase } : {}),
    cwd,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    pid: child.pid || null,
    exit_code: child.status ?? null,
    signal: child.signal || null,
    spawn_error: child.error ? { name: child.error.name, message: child.error.message.slice(0, 1024), code: child.error.code || null } : null,
    stdout_bytes: stdout.length,
    stderr_bytes: stderr.length,
    stdout_truncated: stdout.length > PROCESS_EVIDENCE_LIMIT,
    stderr_truncated: stderr.length > PROCESS_EVIDENCE_LIMIT,
  };
  return { metadata, stdout, stderr };
}

async function saveStageCommand(root, directory, run) {
  const refs = { stdout_path: `${directory}/stdout.log`, stderr_path: `${directory}/stderr.log`, process_path: `${directory}/process.json` };
  const paths = Object.fromEntries(Object.entries(refs).map(([key, ref]) => [key, sessionOutputPath(root, ref)]));
  const options = { flag: 'wx', mode: 0o600 };
  const metadata = { ...run.metadata, ...refs };
  await writeFile(paths.stdout_path, run.stdout.subarray(-PROCESS_EVIDENCE_LIMIT), options);
  await writeFile(paths.stderr_path, run.stderr.subarray(-PROCESS_EVIDENCE_LIMIT), options);
  await writeFile(paths.process_path, `${JSON.stringify(metadata, null, 2)}\n`, options);
  return metadata;
}

async function persistGateRejection({ session, paths, gate, stage, executionId, errors, instruction, additional_rejections }) {
  await assertWorkspaceTarget(session, paths.refs.feedback);
  let previous = {};
  try {
    const file = await open(paths.files.feedback, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('Stage feedback must be a regular unshared file');
      previous = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) throw new Error('Stage feedback must contain a JSON object');
  const rejection = { gate, stage, execution_id: executionId, errors: Array.isArray(errors) ? errors.map((item) => withFix(item)) : errors, instruction, ...(additional_rejections ? { additional_rejections } : {}), rejected_at: new Date().toISOString() };
  const feedback = { ...previous, gate_rejections: [...(Array.isArray(previous.gate_rejections) ? previous.gate_rejections : []), rejection] };
  const file = await open(paths.files.feedback, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Stage feedback must be a regular unshared file');
    await file.truncate(0);
    await file.writeFile(JSON.stringify(feedback, null, 2) + '\n');
  } finally { await file.close(); }
  return feedback;
}

async function printGateError({ session, paths, gate, stage, executionId, errors, instruction, additional_rejections, relaunchStageId, recovery }) {
  const feedback = await persistGateRejection({ session, paths, gate, stage, executionId, errors, instruction, additional_rejections });
  // The file keeps the whole history; the envelope carries only the path and the latest rejection.
  const retryInput = { feedback_path: paths.files.feedback, gate_rejection: clipRejection(feedback.gate_rejections.at(-1)) };
  process.stdout.write(`${JSON.stringify(gateErrorResult({ gate, executionId, stage, errors, instruction, additional_rejections, outputPath: paths.files.raw, feedbackPath: paths.files.feedback, retryInput, relaunchStageId, recovery, rejectionCount: executionRejectionCount(feedback.gate_rejections, executionId) }))}\n`);
}

// Stage-binding validation is handled separately before taking over the requested stage.
function takeOverStage(args) {
  const index = args.indexOf('--take-over');
  if (index < 0) return null;
  const cancelIndex = args.indexOf('--cancel-execution');
  const cancel = cancelIndex < 0 ? null : args[cancelIndex + 1];
  if (cancelIndex >= 0 && !validExecutionId(cancel)) throw new Error('Invalid cancellation execution id');
  const rest = args.filter((_, i) => i !== index && i !== index + 1 &&
    (cancelIndex < 0 || (i !== cancelIndex && i !== cancelIndex + 1)));
  // --plan names the ticket the resumed run builds; it is only needed when the interrupted run's input was lost.
  const planIndex = rest.indexOf('--plan');
  const plan = planIndex < 0 ? null : rest[planIndex + 1];
  const core = planIndex < 0 ? rest : rest.filter((_, i) => i !== planIndex && i !== planIndex + 1);
  if (args[index + 1] !== 'true' || core.length !== 2 || core[0] !== '--stage-id' || !core[1] || (planIndex >= 0 && (!plan || plan.startsWith('--')))) throw new Error('Taking over an interrupted stage must be requested alone');
  return { stage: core[1], plan, cancel };
}

// prepare + start in one call: the orchestrator gets exactly what it needs to spawn the subagent and then bind it.
// With --take-over true the stage an ended Codex conversation left running is first recorded as interrupted and
// this conversation (Codex or Claude Code) becomes the orchestrator; the launch then resumes that stage with a fresh execution.
async function launchStage(requestedArgs, verbose) {
  const scripts = fileURLToPath(new URL('.', import.meta.url));
  const attemptId = randomUUID();
  const directory = launchAttemptDirectory(attemptId);
  const receiptRef = `${directory}/prepared.json`;
  const stageIndex = requestedArgs.findIndex((argument, index) => index % 2 === 0 && argument === '--stage-id');
  const stageId = stageIndex < 0 ? undefined : requestedArgs[stageIndex + 1];
  errorContext.stageId = stageId;
  const launchWorkspace = async () => {
    const context = resolveCommandContext();
    return context.worktree_ref ? { ...context, session: await cliSession(context.root, context.worktree_ref) } : null;
  };
  const run = (script, scriptArgs, phase) => runStageCommand([process.execPath, join(scripts, script), ...scriptArgs], {
    cwd: process.cwd(), phase,
    ...(phase === 'prepare' ? { env: { ...process.env, HARNESS_NATIVE_LAUNCH_ATTEMPT_ID: attemptId } } : {}),
  });
  const succeeded = ({ metadata }) => metadata.exit_code === 0 && !metadata.spawn_error;

  async function preparedReceipt(root) {
    const file = await open(sessionOutputPath(root, receiptRef, { create: false }), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024) return null;
      return JSON.parse(await file.readFile('utf8')).execution_id;
    } finally { await file.close(); }
  }

  async function confirmedPreparedId({ root, session, worktree_ref }, printedId) {
    const id = printedId || await preparedReceipt(root);
    if (!validExecutionId(id)) return null;
    const input = await readExecutionInput({ root, execution_id: id });
    if (input.session_directory !== session || input.context?.worktree_ref !== worktree_ref || input.context?.stage_id !== stageId) return null;
    await validateSkillInput({ root, input });
    return id;
  }

  async function launchFailure(run, knownExecutionId) {
    const phase = run.metadata.phase;
    const context = await launchWorkspace().catch(() => null);
    const preparedExecutionId = phase === 'prepare' && context ? await confirmedPreparedId(context, knownExecutionId).catch(() => null) : knownExecutionId;
    const startWasRefused = phase === 'start' && !run.metadata.pid && SPAWN_REFUSALS.has(run.metadata.spawn_error?.code);
    const canStart = Boolean(preparedExecutionId && (phase === 'prepare' || startWasRefused));
    const printed = !succeeded(run) && lastJson(run.stderr);
    const explained = typeof printed?.error === 'string' && typeof printed.code === 'string' && typeof printed.why === 'string' ? printed : null;
    let command = run.metadata, evidenceError = 'No registered launch workspace';
    if (context) {
      try {
        command = await saveStageCommand(context.root, directory, run);
        evidenceError = undefined;
      } catch (error) { evidenceError = error.code || error.message; }
    }
    const payload = launchChildError({ phase, missingResult: succeeded(run), command, preparedExecutionId, canStart, explained, evidenceError });
    return Object.assign(new Error(payload.error), { explained: payload });
  }

  const bindingIndex = requestedArgs.indexOf('--stage-binding');
  const bindingArgs = bindingIndex < 0 ? [] : requestedArgs.slice(bindingIndex, bindingIndex + 2);
  if (bindingIndex >= 0 && (!bindingArgs[1] || bindingArgs[1].startsWith('--') || requestedArgs.lastIndexOf('--stage-binding') !== bindingIndex)) throw new Error('Invalid argument: --stage-binding requires one JSON value');
  const takeOver = takeOverStage(requestedArgs.filter((_, i) => bindingIndex < 0 || (i !== bindingIndex && i !== bindingIndex + 1)));
  const takeOverId = takeOver?.stage ?? null;
  let args = requestedArgs, taken = null;
  if (takeOverId) {
    errorContext.stageId = takeOverId;
    const takeover = run('harness-prepare-input.mjs', ['--stage-id', takeOverId, '--take-over-interrupted', 'true', ...(takeOver.cancel ? ['--cancel-execution', takeOver.cancel] : []), ...bindingArgs], 'takeover');
    taken = lastJson(takeover.stdout);
    if (!succeeded(takeover) || taken?.status !== 'ready' || taken.stage_id !== takeOverId || !validExecutionId(taken.execution_id)) throw await launchFailure(takeover);
    // The resumed run builds the same ticket: --plan from the caller, else the plan the interrupted run recorded.
    const plan = takeOver.plan || taken.plan_id;
    const takeoverWorkspace = await launchWorkspace();
    const takeoverRoot = takeoverWorkspace?.root;
    const priorDrafts = taken.execution_id && takeoverRoot ? await stageDocumentDrafts(takeoverRoot, taken.execution_id).catch(() => []) : [];
    const priorDraft = priorDrafts.length ? sessionOutputPath(takeoverRoot, `runtime/executions/${taken.execution_id}/document-drafts/workspace`, { create: false }) : null;
    const draftNote = priorDraft ? ` Reuse the saved document drafts from the interrupted execution at ${priorDraft} as source material; do not overwrite them automatically.` : '';
    const recoveryFeedback = `${TAKEOVER_FEEDBACK}${draftNote}${taken.rejected_feedback_path ? ` The prior completion gate rejected the result. Read the persisted rejection at ${taken.rejected_feedback_path} and repair those findings; preserve the existing draft and answers, and rerun any required independent review.` : ''}`;
    args = ['--stage-id', takeOverId, ...(plan ? ['--plan', plan] : []), '--feedback', recoveryFeedback, ...bindingArgs];
  }
  const prepare = run('harness-prepare-input.mjs', [...args, '--verbose'], 'prepare');
  const prepared = lastJson(prepare.stdout);
  const id = prepared?.input?.execution_id;
  const hasInput = validExecutionId(id) && prepared.input.context?.stage_id === stageId;
  const noStart = !prepared?.input && (prepared?.waiting_for_answers === true || (prepared?.status === 'clarification_needed' && prepared.stage_id === stageId) || prepared?.waiting_for_running_stage === true || (prepared?.status === 'ready' && prepared.stage_id === stageId));
  if (!succeeded(prepare) || (!hasInput && !noStart)) throw await launchFailure(prepare, hasInput ? id : undefined);
  // A saved answer, a partial answer batch or a restart/discard does not start a stage: show what prepare reports.
  if (!hasInput) return verbose ? prepared : compactPrepared(prepared);
  errorContext.executionId = id;
  const start = run('harness-native-stage.mjs', ['start', '--execution-id', id, ...(verbose ? ['--verbose'] : [])], 'start');
  const started = lastJson(start.stdout);
  if (!succeeded(start) || !started?.binding || !['input_path', 'guide', 'schema_path', 'output_path', 'agent_profile'].every((field) => typeof started[field] === 'string' && started[field]) || (verbose && started.execution_id !== id)) throw await launchFailure(start, id);
  try {
    const context = await launchWorkspace();
    if (context) {
      await unlink(sessionOutputPath(context.root, receiptRef, { create: false }));
      await rmdir(sessionOutputPath(context.root, directory, { create: false }));
    }
  } catch { /* Cleanup must not replace a valid launch result. */ }
  const launched = launchResult({ prepared, started });
  const takenOver = taken ? { taken_over: { previous_execution_id: taken.execution_id, previous_session_id: taken.previous_session_id, verified: taken.verified, ...(verbose ? { backup: taken.backup } : {}) } } : {};
  return verbose ? { ...launched, ...takenOver, input: prepared.input } : { ...launched, ...takenOver };
}

const REPLY_USAGE = `harness.mjs reply --text '<the user's reply>' [--choices '[{"question_id":"<id>","option_id":"<id>"}]' | --intent approve|recommended]`;

// `answer --text '<reply>'` is `launch --answer-text '<reply>'` without a stage: the waiting stage is the one whose questions
// (or approval gate) the reply is for.
function answerArguments(args) {
  // `answer --revise-text '<reply>' --revise-stage <stage-id>` replaces what a finished stage was given (see answer-text.mjs resolveRevision).
  if (args.includes('--revise-text')) {
    if (args.filter((argument, index) => index % 2 === 0 && argument.startsWith('--')).some((argument) => !['--revise-text', '--revise-stage', '--rerun', '--stage-binding'].includes(argument)) || args.length > 8) throw new Error(`Usage: ${REPLY_USAGE}`);
    return args;
  }
  const textIndex = args.indexOf('--text');
  if (textIndex < 0 || args.filter((argument, index) => index % 2 === 0 && argument.startsWith('--')).some((argument) => !['--text', '--choices', '--intent', '--stage-binding'].includes(argument)) || args.length > 6) throw new Error(`Usage: ${REPLY_USAGE}`);
  return args.map((argument) => argument === '--text' ? '--answer-text' : argument);
}

// Turns --answer-text into the existing --answer / approval options (or a clarification request), see answer-text.mjs.
async function withAnswerText(args) {
  // `--revise-stages '[{"stage":"<id>","feedback":"<text>"}]'`: one revision naming several owner stages (see answer-text.mjs).
  const stagesIndex = args.findIndex((argument, position) => position % 2 === 0 && argument === '--revise-stages');
  if (stagesIndex >= 0) {
    if (args.some((argument, position) => position % 2 === 0 && ['--revise-text', '--revise-stage', '--answer-text', '--text', '--choices', '--intent'].includes(argument))) throw new Error('--revise-stages는 단독으로 써야 합니다. --revise-text, --revise-stage, 답변, --choices와 함께 쓸 수 없습니다');
    let request;
    try { request = JSON.parse(args[stagesIndex + 1]); } catch { throw new Error('--revise-stages에는 {"stage", "feedback"} 항목의 JSON 목록이 필요합니다'); }
    const { root } = resolveCommandContext();
    const { resolveRevisionDirectives } = await import('../../.harness/src/workflow/answer-text.mjs');
    const target = resolveRevisionDirectives(root, request);
    const refuse = (message, next) => Object.assign(new Error(message), { explained: { error: message, code: 'USER_REVISION_REFUSED', why: message, next } });
    if (target.error) throw refuse(target.error, [contextCommand()]);
    const rest = args.filter((_, position) => position !== stagesIndex && position !== stagesIndex + 1);
    if (rest.some((argument, position) => position % 2 === 0 && ['--stage-id', '--feedback', '--user-revision', '--revision-directives'].includes(argument))) throw new Error('--revise-stages는 단계를 직접 지정합니다. 함께 --stage-id, --feedback, --user-revision을 넘기지 마세요');
    return { args: [...target.args, ...rest] };
  }
  const revisionIndex = args.findIndex((argument, position) => position % 2 === 0 && argument === '--revise-text');
  const index = revisionIndex >= 0 ? revisionIndex : args.findIndex((argument, position) => position % 2 === 0 && argument === '--answer-text');
  if (index < 0) return { args };
  const text = args[index + 1];
  if (typeof text !== 'string' || !text.trim()) throw new Error('The reply for --answer-text must not be empty');
  const option = (name) => { const at = args.findIndex((argument, position) => position % 2 === 0 && argument === name); return { at, value: at < 0 ? null : args[at + 1] ?? null }; };
  const intent = option('--intent'), choices = option('--choices'), owner = option('--revise-stage'), rerun = option('--rerun');
  const used = [index, ...[intent, choices, owner, rerun].map(({ at }) => at).filter((at) => at >= 0)];
  const rest = args.filter((_, position) => !used.some((at) => position === at || position === at + 1));
  const stageIndex = rest.findIndex((argument, position) => position % 2 === 0 && argument === '--stage-id');
  const named = stageIndex < 0 ? null : rest[stageIndex + 1];
  const { REPLY_INTENTS, resolveReplyTarget, resolveRevision } = await import('../../.harness/src/workflow/answer-text.mjs');
  if (intent.at >= 0 && (revisionIndex >= 0 || !REPLY_INTENTS.includes(intent.value))) throw new Error(`--intent must be ${REPLY_INTENTS.join(' or ')} and goes only with a reply`);
  if (choices.at >= 0 && (revisionIndex >= 0 || intent.at >= 0 || !choices.value)) throw new Error('--choices needs a JSON value and goes only with a reply without --intent');
  if (rerun.at >= 0 && (revisionIndex < 0 || rerun.value !== 'true')) throw new Error(`Usage: ${REPLY_USAGE}`);
  if (owner.at >= 0 && revisionIndex < 0) throw new Error('--revise-stage goes only with --revise-text');
  const { root } = resolveCommandContext();
  const target = revisionIndex >= 0 ? resolveRevision(root, text, owner.value, { rerun: rerun.at >= 0 }) : resolveReplyTarget(root, text, { intent: intent.value, choices: choices.value });
  const refuse = (message, next) => Object.assign(new Error(message), { explained: { error: message, code: 'ANSWER_REFUSED', why: message, next } });
  if (target.error) throw refuse(target.error, [contextCommand(), `To replace an answer already stored for a finished stage with the user's real reply: node .harness/scripts/harness.mjs reply --revise-text '<the user reply>' --revise-stage <stage-id>`]);
  if (named && target.stageId && !target.revision && named !== target.stageId) throw refuse(`${target.stageId} is the stage waiting for this reply, not ${named}.`, [`Pass the reply without naming a stage: node .harness/scripts/${REPLY_USAGE}`]);
  if (target.clarification) return { result: { status: 'clarification_needed', stage_id: target.stageId, message: target.clarification, ...(target.revisable_stages ? { revisable_stages: target.revisable_stages } : {}), next: 'Judge the user\'s meaning yourself and declare it (choices, approve, recommended or revise <stage-id>) with their words verbatim; if unsure ask the user in Korean. Nothing was recorded or started.' } };
  // A question answer must be the user's own reply sent after the question was shown, like an approval; an earlier reply is never reused.
  if ((target.args?.includes('--answer') || target.revision) && target.since !== undefined) {
    const { userSpokeSince, describeReplySearch } = await import('../../.harness/src/workflow/user-inputs.mjs');
    const { spoke, check } = await userSpokeSince({ root, text, since: target.since });
    const search = check?.search;
    if (!spoke) {
      const message = `The answer was not recorded: no user message arrived after the question was shown (passed ${target.revision ? '--revise-text' : '--text'}). ${describeReplySearch(search, { gate: `${target.stageId} ${target.executionId || ''} asked its question`.replace('  ', ' ') })}`;
      throw refuse(message, ['Show the questions to the user and wait for their reply; then pass that reply as --text. Never answer on the user\'s behalf or reuse an earlier reply.']);
    }
  }
  // ADR-016 D3c: the publication approval is checked against the transcript like any approval, recorded on to-ticket,
  // and launches nothing; `harness.mjs next` then publishes in-process.
  if (target.publication) {
    const { inspectUserReply, describeReplySearch, approvalRefusal } = await import('../../.harness/src/workflow/user-inputs.mjs');
    const publication = await inspectUserReply({ root, text, since: target.since, allowPlainReply: true });
    if (!publication.matched) throw approvalRefusal('Publication approval answer was not recorded', describeReplySearch(publication.search, { gate: 'the reviewed plan set finished' }), publication.search);
    const { recordPublicationApproval } = await import('../../.harness/src/workflow/runner-publication.mjs');
    await recordPublicationApproval(root, { answer: text });
    return { result: { status: 'approved', stage_id: 'to-ticket', approval: 'publication', next: 'Publication approval recorded. Run `node .harness/scripts/harness.mjs next` to publish and continue.' } };
  }
  // The last tactical-code ticket's approval is checked against the transcript like any approval and recorded; `next` then runs the completion check.
  if (target.acknowledged && target.completion) {
    const { inspectUserReply, describeReplySearch, approvalRefusal } = await import('../../.harness/src/workflow/user-inputs.mjs');
    const checked = await inspectUserReply({ root, text, since: target.since, allowPlainReply: true });
    if (!checked.matched) throw approvalRefusal('Approval answer was not recorded', describeReplySearch(checked.search, { gate: 'the last ticket finished' }), checked.search);
    await (await import('../../.harness/src/workflow/last-ticket-completion.mjs')).recordLastTicketApproval(root, { answer: text });
    return { result: { status: 'approved', stage_id: target.stageId, approval: 'completion', next: target.next } };
  }
  if (target.acknowledged) return { result: { status: 'approved', stage_id: target.stageId, next: target.next } };
  return { args: [...target.args, ...(stageIndex < 0 ? rest : rest.filter((_, position) => position !== stageIndex && position !== stageIndex + 1))], ...(target.notice ? { notice: target.notice } : {}) };
}

const OWN_ERROR_FAILED_LIMIT = 3;
const NATIVE_STAGE_USAGE = 'Usage: harness-native-stage.mjs launch --stage-id STAGE [prepare options] | answer --text \'<reply>\' [--choices JSON | --intent approve|recommended] | start|spawn-record|inspect|reconcile|recover-interrupted|bind|receive|finish|fail|cancel|restore-submitted --execution-id ID [--agent-id ID] [--reason TEXT] (run inside the workflow worktree; --root and --worktree-ref are found automatically). Prepare options: see harness-prepare-input.mjs --help';
if (['--help', '-h'].includes(process.argv[2])) { process.stdout.write(`${NATIVE_STAGE_USAGE}\n`); process.exit(0); }
try {
  const [requestedAction, ...rest] = process.argv.slice(2), opts = {};
  let action = requestedAction;
  errorContext.action = action;
  const { args, verbose } = extractVerbose(rest);
  if (action === 'launch' || action === 'answer') {
    const requested = await withAnswerText(action === 'answer' ? answerArguments(args) : args);
    const started = requested.result ?? await launchStage(requested.args, verbose);
    // An approval that was turned into the requirements recheck: the one sentence the user hears (Korean).
    const launchedBase = requested.notice ? { ...started, user_notice_ko: requested.notice } : started;
    // A scheduled execution must tell the orchestrator how to spawn its worker; empty or spawn-less output would strand the stage.
    let launched = launchedBase;
    if (launched?.status === 'launched' && launched.binding?.provider === 'codex') {
      const { ambiguous } = await (await import('../../.harness/src/workflow/claude-stage-dispatch.mjs')).reserveCodexStageWorker(process.cwd(), launched);
      // The SubagentStart hook cannot tell two waiting workers of one profile apart, so this launch says bind is required.
      if (ambiguous && typeof launched.next?.spawn === 'string') launched = { ...launched, bind_required: true, next: { ...launched.next, spawn: `${launched.next.spawn}. Another stage worker of this profile is waiting, so the hook cannot tell them apart: bind is required, run next.bind with the real agent id right after spawn_agent` } };
    }
    if (launched === undefined || launched === null || (launched.status === 'launched' && typeof launched.next?.spawn !== 'string')) throw new Error(`${action} scheduled an execution but printed no worker-start instruction (next.spawn); rerun launch for the stage`);
    await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify(launched)}\n`, (error) => error ? reject(error) : resolve()));
    process.exit(0);
  }
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace(/^--/, '');
    if (!args[i]?.startsWith('--') || !['root', 'worktree-ref', 'execution-id', 'reason', 'agent-id', 'repair-binding', 'allow-late-questions', 'late-questions-as-defaults'].includes(key) || !args[i + 1] || Object.hasOwn(opts, key)) throw new Error('Invalid native stage arguments');
    opts[key] = args[i + 1];
  }
  if (!['start', 'spawn-record', 'inspect', 'reconcile', 'recover-interrupted', 'bind', 'join', 'receive', 'draft-ready', 'bind-writer', 'write-documents', 'finish', 'fail', 'cancel', 'restore-submitted'].includes(action) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(opts['execution-id'] || '')) throw new Error('Usage: harness-native-stage.mjs launch --stage-id STAGE [prepare options] | start|spawn-record|inspect|reconcile|recover-interrupted|bind|receive|draft-ready|bind-writer|write-documents|finish|fail|cancel --execution-id ID [--agent-id ID] [--reason TEXT] (run inside the workflow worktree; --root and --worktree-ref are found automatically)');
  errorContext.executionId = opts['execution-id'];
  // ADR-016 D2: stage workers write their owned documents directly; the document writer and its actions are gone.
  if (['draft-ready', 'bind-writer', 'write-documents'].includes(action)) throw new Error(`${action} was removed: stage workers write their own documents directly and no document writer exists. Run node .harness/scripts/harness.mjs next for the next step.`);
  // --root and --worktree-ref are optional: the current worktree supplies them, and an explicit value must match it.
  const commandContext = resolveCommandContext({ root: opts.root, worktreeRef: opts['worktree-ref'] });
  if (!commandContext.worktree_ref) throw new Error(`Workflow commands require a registered linked worktree; change directory to the target worktree: no workflow worktree was found at ${commandContext.root}`);
  opts.root ??= commandContext.root;
  opts['worktree-ref'] ??= commandContext.worktree_ref;
  if (!isAbsolute(opts.root || '')) throw new Error('Invalid native stage arguments');
  const root = opts.root, id = opts['execution-id'];
  errorContext.root = root;
  if (['fail', 'cancel'].includes(action) && !opts.reason?.trim()) throw new Error('A native subagent failure reason is required');
  if (!['fail', 'cancel'].includes(action) && opts.reason) throw new Error('Failure reason applies only to fail');
  if (['bind', 'join', 'receive'].includes(action) !== Boolean(opts['agent-id'])) throw new Error('Native agent ID is required only for bind, join and receive');
  if (opts['repair-binding'] && (action !== 'bind' || opts['repair-binding'] !== 'true')) throw new Error('--repair-binding true is only valid with bind');
  const session = await cliSession(root, opts['worktree-ref']);
  const input = await readExecutionInput({ root, execution_id: id });
  await validateSkillInput({ root, input });
  if (input.skill === 'spec-me' || input.context?.stage_id === 'spec-me') throw new Error('spec-me has been removed; continue from tactical-design with tactical-to-code');
  if (input.session_directory !== session || input.context?.worktree_ref !== opts['worktree-ref'] || input.context?.parent_execution_id || input.skill === 'workflow-compose') throw new Error('Invalid native stage workspace or input');
  errorContext.stageId = input.context?.stage_id || input.skill;
  const { workflow, stage } = await resolveWorkflowStage({ root, input });
  const binding = await resolveSkillBinding({ root, skill: input.skill, workflow, stage, workflowBinding: input.context?.workflow_binding || null, executionProvider: input.context?.provider || null, requestedStageBinding: input.context?.requested_stage_binding, batch: (input.context?.plan_ids?.length || 0) > 0 });
  if ((input.context?.provider && input.context.provider !== binding.provider) || (input.context?.orchestrator_provider && input.context.orchestrator_provider !== binding.provider) || (input.context?.resume_provider && input.context.resume_provider !== binding.provider)) throw new Error('Execution provider must match the orchestrator and binding');
  const paths = stageExecutionPaths(root, id);
  const planSetId = input.context?.plan_set_id || commandContext.plan_set_id;
  if (action === 'start') {
    // An input prepared before the flow was complete (or by an older Harness) still cannot start a stage out of order.
    const flow = await readSkillSessionJson({ root, session_directory: input.context?.control_session_directory || session, path: input.context?.workflow_ref ? 'runtime/orchestrator/workflow.json' : 'runtime/orchestrator/state.json' }).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    const orderViolation = flow ? preSpecOrderViolation((flow.state || flow).stages, input.context?.stage_id || input.skill) : null;
    if (orderViolation) throw new Error(orderViolation);
    const tacticalViolation = flow ? tacticalImplementationOrderViolation((flow.state || flow).stages, input.context?.stage_id || input.skill) : null;
    if (tacticalViolation) throw new Error(tacticalViolation);
    if (flow) {
      const { assertFrontendTicketOrder } = await import('../../.harness/src/workflow/stage-input.mjs');
      await assertFrontendTicketOrder({ root, session, state: flow.state || flow, stageId: input.context?.stage_id || input.skill, planSetId: input.context?.plan_set_id, planId: input.context?.plan_id });
    }
    await writeOutputSchema({ root, input, prefix: `runtime/executions/${id}`, path: paths.files.schema, provider: binding.provider });
    const guide = [`.harness/internal-skills/${input.skill}/GUIDE.md`, `.codex/skills/${input.skill}/SKILL.md`, `.claude/skills/${input.skill}/SKILL.md`].find((path) => existsSync(join(root, path)));
    if (!guide) throw new Error(`Skill instruction is missing: ${input.skill}`);
    const { profile, sandbox } = await resolveAgentSandbox({ root, input, workflow, stage });
    const requirementsDraft = input.skill === 'requirements' && input.context?.workspace?.documents?.requirements
      ? await prepareRequirementsDraft({ root, paths, input, requirementsPath: input.context.workspace.documents.requirements }) : null;
    // ADR-016 D5: a plan set whose requirements.md has BIZ items and no requirements.json migrates once, before the baseline.
    const { REQUIREMENTS_STAGES } = await import('../../.harness/src/workflow/worktree-stages.mjs');
    const requirementsMigrated = REQUIREMENTS_STAGES.includes(input.skill) && planSetId
      ? (await import('../../.harness/src/workflow/requirements-json.mjs')).migrateRequirementsJson(root, planSetId) : null;
    // The finish ownership check compares the working tree against this baseline.
    snapshotStageDocuments(root, join(paths.directory, 'document-baseline.json'));
    if (input.skill === QUICK_FIX_STAGE && isQuickFixRequest(input.scope)) {
      // The first baseline survives retries so previous attempts' work cannot be mistaken for user changes or silently dropped.
      const baseline = join(session, 'runtime/orchestrator/quick-fix-baseline.json');
      await assertWorkspaceTarget(session, 'runtime/orchestrator/quick-fix-baseline.json');
      await writeFile(baseline, JSON.stringify(quickFixWorkspaceSnapshot(root)), { flag: 'wx', mode: 0o600 })
        .catch((error) => { if (error.code !== 'EEXIST') throw error; });
    }
    await (await import('../../.harness/src/workflow/stage-commit.mjs')).recordUntrackedBaseline(root, input);
    // A browser stage checks its role's network, a Chromium launch and (for real zoom) a headed display before any worker
    // exists; a failure is ENVIRONMENT_UNAVAILABLE with each fix and leaves the prepared execution unstarted.
    const { prepareStageBrowserEnvironment, releaseStageBrowserEnvironment } = await import('../../.harness/src/workflow/browser-environment.mjs');
    const agentProfile = await stageAgentProfile({ root, profile, skill: input.skill, provider: binding.provider });
    const browserEnvironment = await prepareStageBrowserEnvironment({ root, input, profile: agentProfile, provider: binding.provider, executionDirectory: paths.directory, startCommand: nativeCommand('start', id) });
    const started = { execution_id: id, workspace: root, input_path: await executionInputAbsolutePath(root, id), guide: join(root, guide), schema_path: paths.files.schema, output_path: paths.files.raw, agent_profile: agentProfile, sandbox, binding,
      ...(requirementsDraft ? { document_draft_root: requirementsDraft.root, requirements_draft_path: requirementsDraft.path } : {}),
      ...(stageCovers(input.skill, 'requirements-fix') && input.context?.previous_document_draft_root ? { previous_document_draft_root: input.context.previous_document_draft_root } : {}),
      ...(existsSync(paths.files.answers) ? { answers_path: paths.files.answers } : {}),
      ...(browserEnvironment ? { browser_environment_path: browserEnvironment.path } : {}),
      ...(existsSync(paths.files.feedback) ? { feedback_path: paths.files.feedback } : {}),
      ...(requirementsMigrated ? { requirements_migrated: requirementsMigrated } : {}),
    };
    // The record is stored before the running claim: a process that dies after the claim leaves `next` able to spawn the worker from it.
    const startedRef = `runtime/executions/${id}/started.json`;
    const startedPath = join(session, startedRef);
    await assertWorkspaceTarget(session, startedRef);
    await mkdir(dirname(startedPath), { recursive: true, mode: 0o700 });
    await writeFile(startedPath, `${JSON.stringify(started)}\n`, { mode: 0o600 });
    try { await recordExecutionState({ root, input, binding, status: 'running', nativeClaim: true }); }
    catch (error) { if (browserEnvironment) await releaseStageBrowserEnvironment(paths.directory); throw error; }
    // A Codex worker would read the GUIDE, input, schema and references one call at a time; one assignment file holds them.
    if (submitsItself(binding.provider)) {
      try {
        const { buildAssignment, writeAssignmentFile } = await import('../../.harness/src/workflow/stage-assignment.mjs');
        const { helperSpawnBindings } = await import('../../.harness/scripts/harness-fresh-agent.mjs');
        const stageId = input.context?.stage_id || input.skill;
        const taskName = codexTaskName(stageId, id);
        const agentId = `/root/${taskName}`;
        let deciderCount = 0, deciderLine = '';
        if (input.skill === 'tactical-design' && planSetId) {
          try {
            const { invariantDecisionAssignment, decisionShardCount } = await import('../../.harness/src/workflow/invariant-decision-assignment.mjs');
            const assigned = await invariantDecisionAssignment({ root, planSetId, executionId: id });
            deciderCount = assigned.shard_count;
            // Rules whose inputs are unchanged keep the earlier executions' complete decisions; deciders cover only the rest.
            const { reusableDecisions, reusedDecisionsRef } = await import('../../.harness/src/workflow/invariant-decision-assignment.mjs');
            const reusable = await reusableDecisions({ root, executionId: id, inputHash: assigned.input_hash, digests: assigned.digests });
            if (reusable) {
              const reusedPath = join(session, reusedDecisionsRef(id));
              await mkdir(dirname(reusedPath), { recursive: true, mode: 0o700 });
              await writeFile(reusedPath, `${JSON.stringify(reusable, null, 2)}\n`, { mode: 0o600 });
              const reused = new Set(reusable.reused_rule_ids || []);
              const rest = Object.keys(assigned.digests).filter((ruleId) => !reused.has(ruleId));
              if (!rest.length) {
                deciderLine = `Invariant boundary decisions for the unchanged requirements and domain model are in ${reusedPath}; use them and do not start invariant_boundary_decider helpers unless you change domain-model, and then only after domain-model passes its section self-check.`;
              } else {
                deciderCount = decisionShardCount(rest);
                deciderLine = `Invariant boundary decisions for ${[...reused].join(', ')} are already made (their requirements and domain-model text is unchanged) and are in ${reusedPath}; use them. When you decide boundaries, start ${deciderCount} invariant_boundary_decider helper${deciderCount > 1 ? 's' : ''} in parallel, only after domain-model passes its section self-check; they cover only the other ids: ${rest.join(', ')}.`;
              }
            }
          } catch {}
        }
        let reviewLine = '';
        if (planSetId && (input.skill === 'tactical-design' ? input.context?.tactical_design_review_required === true : input.skill === 'interface' && input.context?.tactical_contract_review_required)) {
          try {
            const mode = input.skill === 'tactical-design' ? 'design' : 'interface';
            const { interfaceReviewLine, reviewStartPlan, reviewStartText } = await import('../../.harness/src/workflow/review-start-line.mjs');
            // The rule check has its own line below; this one is the contract reviewers only.
            reviewLine = mode === 'interface' ? await interfaceReviewLine({ root, planSetId, executionId: id, feedback: await readFile(paths.files.feedback, 'utf8').then((text) => JSON.parse(text).feedback, () => null) }) : `Independent review: ${reviewStartText({ ruleCheckPending: 0, shardsToStart: (await reviewStartPlan({ root, planSetId, executionId: id, mode })).shardsToStart })}`;
          } catch {}
        }
        if (planSetId && input.skill === 'tactical-design' && input.context?.tactical_design_review_required === true) {
          const { designRuleLine } = await import('../../.harness/src/workflow/design-rule-check.mjs');
          const { designRecheckLine } = await import('../../.harness/src/workflow/review-start-line.mjs');
          reviewLine = await designRecheckLine({ root, planSetId, executionId: id, feedback: await readFile(paths.files.feedback, 'utf8').then((text) => JSON.parse(text).feedback, () => null) }).catch(() => null)
            ?? ['Order: make all edits and pass the self-check of all four sections first; Harness turns away a reviewer started while one of them fails. Then start every reviewer below in one round', await designRuleLine({ root, planSetId, executionId: id }).catch(() => ''), reviewLine.replace(/\.$/, '')].filter(Boolean).join('.\n');
        }
        const researchLine = planSetId && input.skill === 'tactical-design' ? await (await import('../../.harness/src/workflow/design-code-research.mjs')).designResearchLine({ root, session, planSetId, executionId: id }) : '';
        const text = buildAssignment(root, { ...started, stage_id: stageId, agent_id: agentId, receive_command: nativeReceiveCommand(id, agentId) }, { provider: binding.provider, helpers: helperSpawnBindings(root), deciderCount, reviewLine, deciderLine, researchLine });
        started.assignment_path = await writeAssignmentFile({ session, executionId: id, directory: paths.directory, text });
        started.task_name = taskName;
      } catch { /* the worker reads the files by their paths */ }
    }
    process.stdout.write(`${JSON.stringify(verbose ? started : compactStarted(started, { executionId: id }))}\n`);
  } else if (action === 'spawn-record') {
    // Read-only: hands `next` the launch record of a stage whose `start` claimed it but whose process died before the launch was stored.
    const flowState = await readSkillSessionJson({ root, session_directory: input.context?.control_session_directory || session, path: input.context?.workflow_ref ? 'runtime/orchestrator/workflow.json' : 'runtime/orchestrator/state.json' });
    const stages = legacyMergedStages((flowState.state || flowState).stages || {});
    const recordStageId = input.context?.stage_id || input.skill;
    const entry = stages[recordStageId];
    if (!entry || entry.execution_id !== id || entry.status !== 'running' || !entry.native_managed) throw new Error('spawn-record needs this execution to be the stage\'s running native execution');
    if (entry.native_agent_id) throw new Error('spawn-record refused: a worker is already bound to this execution');
    if (existsSync(paths.files.raw)) throw new Error('spawn-record refused: the execution already has output');
    let record = null;
    try { record = JSON.parse(await readFile(join(session, `runtime/executions/${id}/started.json`), 'utf8')); } catch { /* an older Harness did not store it */ }
    if (!record?.binding) {
      const guide = [`.harness/internal-skills/${input.skill}/GUIDE.md`, `.codex/skills/${input.skill}/SKILL.md`, `.claude/skills/${input.skill}/SKILL.md`].find((path) => existsSync(join(root, path)));
      if (!guide) throw new Error(`Skill instruction is missing: ${input.skill}`);
      const { profile, sandbox } = await resolveAgentSandbox({ root, input, workflow, stage });
      const agentProfile = await stageAgentProfile({ root, profile, skill: input.skill, provider: binding.provider });
      record = { execution_id: id, workspace: root, input_path: await executionInputAbsolutePath(root, id), guide: join(root, guide), schema_path: paths.files.schema, output_path: paths.files.raw, agent_profile: agentProfile, sandbox, binding,
        ...(existsSync(paths.files.answers) ? { answers_path: paths.files.answers } : {}),
        ...(existsSync(paths.files.feedback) ? { feedback_path: paths.files.feedback } : {}) };
    }
    process.stdout.write(`${JSON.stringify(launchResult({ prepared: { input }, started: record }))}\n`);
  } else {
    const state = await readSkillSessionJson({ root, session_directory: input.context?.control_session_directory || session, path: input.context?.workflow_ref ? 'runtime/orchestrator/workflow.json' : 'runtime/orchestrator/state.json' });
    // A pre-ADR-016 D3 stage id still names the merged stage that now holds its running execution.
    const nativeStages = legacyMergedStages((state.state || state).stages || {});
    const nativeStageId = input.context?.stage_id || input.skill;
    const current = nativeStages[nativeStageId]?.execution_id === id ? nativeStages[nativeStageId] : nativeStages[mergedStageId(nativeStageId)]?.execution_id === id ? nativeStages[mergedStageId(nativeStageId)] : nativeStages[nativeStageId];
    if (action === 'finish' && current?.execution_id === id && current.native_managed && current.native_finished && ['completed', 'waiting'].includes(current.status)) {
      // The SubagentStop hook already recorded this execution; replay its compact result without re-running gates or recording anything.
      const envelope = await readSkillSessionJson({ root, session_directory: session, path: paths.refs.returned });
      const stale = envelope.status === 'completed' ? (await import('../../.harness/src/workflow/stage-reopen.mjs')).staleStages(state.state || state) : null;
      const requirementsPresent = input.skill !== 'requirements' || Boolean(input.context?.plan_set_id && (await (await import('../../.harness/src/workflow/domain-model-gate.mjs')).planSetDocument(root, input.context.plan_set_id, 'requirements.md')).text !== null);
      const stageId = input.context?.stage_id || input.skill;
      const okRequirements = requirementsPresent && input.skill === 'requirements' && envelope.status === 'completed' && envelope.code === 'OK';
      const requirementsRecheck = okRequirements ? (await import('../../.harness/src/workflow/requirements-document-gate.mjs')).recheckRequirementsBeforeApproval({ root, state: state.state || state }) : null;
      const requirementsDefaults = okRequirements ? (await import('../../.harness/src/workflow/requirements-document-gate.mjs')).requirementsDefaults({ root, planSetId: input.context?.plan_set_id }) : [];
      const designApprovalNeeded = Boolean((await import('../../.harness/src/workflow/worktree-stages.mjs')).designApprovalTarget((state.state || state).stages, stageId));
      const replay = compactFinished({ envelope, hookDown: hookWasDown(root, id), designApprovalNeeded, quickFix: input.skill === QUICK_FIX_STAGE && isQuickFixRequest(input.scope), stageId, executionId: id, staleOrder: stale, requirementsPresent, requirementsRecheck, requirementsDefaults, priorApprovalAt: priorRequirementsApproval(state.state || state), requirementsApprovalCarried: carriedRequirementsApproval(state.state || state), session, provider: binding.provider });
      process.stdout.write(`${JSON.stringify(verbose ? { status: envelope.status, code: envelope.code, result_ref: envelope.result_ref, result: envelope.result, ...(stale?.length ? { stale_stages: stale } : {}) } : handBack(root, replay))}\n`);
      process.exit(0);
    }
    if (action === 'restore-submitted') {
      // Runner only: it follows the user's verified retry; the result still passes every finish gate afterwards.
      if (process.env.HARNESS_RUNNER_FINISH !== '1') throw new Error('restore-submitted is run by harness.mjs reply only');
      const { restoreCancelledExecution } = await import('../../.harness/src/workflow/execution-state.mjs');
      await restoreCancelledExecution({ root, input, executionId: id });
      process.stdout.write(`${JSON.stringify({ status: 'running', execution_id: id, restored: true })}\n`);
      process.exit(0);
    }
    if (current?.status !== 'running' || current.execution_id !== id || !current.native_managed) throw new Error('Native stage is not running for this execution');
    if (action === 'inspect') {
      let observation = null;
      let codexOutcome = null;
      let modelAttestation = null;
      const workflowState = state.state || state;
      if (binding.provider === 'codex' && current.native_agent_id) {
        const { resolveNativeCodexThread, readNativeCodexOutcome, readNativeCodexAttestation } = await import('../../.harness/src/workflow/native-context.mjs');
        const target = { root, parentSessionId: workflowState.orchestrator_session_id, stage: { ...current, stage_id: input.context?.stage_id || input.skill } };
        const threadId = await resolveNativeCodexThread(target);
        if (threadId) codexOutcome = { thread_id: threadId, outcome: await readNativeCodexOutcome(target, threadId).catch(() => null) };
        if (input.context?.requested_stage_binding) {
          modelAttestation = await readNativeCodexAttestation(target);
          // The hook-time record is written before the worker's task_complete exists; read the finished transcript now.
          if (modelAttestation.status === 'unavailable' && ['completed_turn_metadata_missing', 'attestation_not_recorded', 'transcript_unavailable'].includes(modelAttestation.reason) && codexOutcome?.outcome?.status === 'completed') {
            const { refreshNativeCodexAttestation } = await import('../../.harness/src/workflow/native-context.mjs');
            modelAttestation = await refreshNativeCodexAttestation(target);
          }
        }
      }
      const threadId = codexOutcome?.thread_id || null;
      const relative = `runtime/executions/${id}/native-observations.jsonl`;
      await assertWorkspaceTarget(session, relative);
      let file;
      try {
        file = await open(join(session, relative), constants.O_RDONLY | constants.O_NOFOLLOW);
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('Unsafe native observation log');
        const lines = (await file.readFile('utf8')).trim().split('\n').filter(Boolean);
        const parent = (state.state || state).orchestrator_session_id;
        for (const line of lines) {
          const entry = JSON.parse(line);
          const matchingSession = entry.session_id === parent || threadId && entry.session_id === threadId && entry.agent_id === threadId;
          if (matchingSession && [current.native_agent_id, `/root/${current.native_agent_id}`, threadId].filter(Boolean).includes(entry.agent_id) && ['SubagentStart', 'SubagentStop'].includes(entry.event)) observation = entry;
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      finally { if (file) await file.close(); }
      // Which conversation owns the run, what the agent's own transcript says, and the next step when another (ended)
      // conversation started it: this one cannot wait for or finish an agent it did not spawn, so it takes the stage over.
      const { provider, sessionId: here } = await callerConversation(root);
      const nativeOutcome = codexOutcome?.outcome?.status || null;
      const foreign = foreignRunningStage(workflowState, { provider, sessionId: here });
      const finishable = foreign && nativeOutcome === 'completed' && existsSync(paths.files.raw) && statSync(paths.files.raw).size > 0;
      const next = finishable ? `Its agent completed and wrote its output; record it: ${nativeCommand('finish', id)}` : foreign ? takeoverStep(foreign) : null;
      process.stdout.write(`${JSON.stringify({ status: current.status, execution_id: id, agent_id: current.native_agent_id || null, thread_id: threadId, observation, ...(nativeOutcome ? { native_outcome: nativeOutcome } : {}), ...(input.context?.requested_stage_binding ? { requested_binding: input.context.requested_stage_binding, model_attestation: modelAttestation, ...(modelAttestation?.status === 'captured' ? { observed_bindings: modelAttestation.turns.map(({ model, reasoning_effort, turn_id }) => ({ model, reasoning_effort, turn_id })) } : {}) } : {}), ...(here && workflowState.orchestrator_session_id ? { session: workflowState.orchestrator_session_id === here && workflowState.orchestrator_provider === provider ? 'this' : 'other' } : {}), output_path: paths.files.raw, schema_path: paths.files.schema, ...(current.native_agent_id ? { receive_command: nativeReceiveCommand(id, current.native_agent_id) } : {}), ...(next ? { next } : {}) })}\n`);
      process.exit(0);
    }
    // The worker registers itself with its first command, so nobody has to bind it and send it the assignment afterwards.
    if (action === 'join') {
      const agentId = opts['agent-id'], owner = (state.state || state), bound = current.native_agent_id;
      const { loadRecoveryPort } = await import('../../.harness/src/providers/workflow-recovery.mjs');
      const port = await loadRecoveryPort(binding.provider);
      const claimed = () => port?.verifyClaimedWorker?.({ root, state: owner, entry: { ...current, execution_id: id }, agentId, ...(bound && bound !== agentId ? { boundAs: bound } : {}) });
      let own = bound === agentId;
      // The conversation file of a worker that has just started may not be written yet.
      for (let attempt = 0; !own && attempt < 5; attempt += 1) { if (attempt) await new Promise((resolve) => setTimeout(resolve, 400)); own = Boolean(await claimed()); }
      if (!own) throw new Error(`The worker ${agentId} is not verified as the direct child of this execution's conversation. Do not start the stage: end your turn with this error, and the orchestrator's next command hands you the assignment.`);
      if (bound) { process.stdout.write(`joined ${id}\n`); process.exit(0); }
    }
    if (action === 'bind' || action === 'join') {
      const agentId = opts['agent-id'];
      let verifiedRebind = null;
      if (opts['repair-binding'] === 'true') {
        if (binding.provider !== 'codex' || !input.context?.orchestrator_session_id || !input.context?.requested_stage_binding || !current.native_agent_id || current.native_agent_id === agentId) throw new Error('Native binding repair requires a differently bound Codex stage with a requested model binding');
        const { verifyNativeCodexWorkerBinding } = await import('../../.harness/src/workflow/native-context.mjs');
        const verify = (nativeAgentId) => verifyNativeCodexWorkerBinding({ root, parentSessionId: input.context.orchestrator_session_id, stage: current, nativeAgentId, requestedBinding: binding });
        const previous = await verify(current.native_agent_id);
        if (previous.status === 'verified') throw new Error('Existing native binding is valid; refusing replacement');
        verifiedRebind = await verify(agentId);
        if (verifiedRebind.status !== 'verified') throw new Error(`Replacement native binding is not verified: ${verifiedRebind.reason || verifiedRebind.status}`);
      }
      // A new bound worker supersedes any result an earlier worker of this execution left behind (for example a blocked hook refusal).
      if (existsSync(paths.files.raw)) await archiveRejectedSubmission(root, paths, id);
      await recordExecutionState({ root, input, binding, status: 'running', nativeAgentId: agentId, nativeAgentRebindVerified: Boolean(verifiedRebind) });
      // The caller may start the worker under a different name from the provisional assignment name.
      // Keep the instructions the worker reads aligned with the actual binding.
      const assignmentPath = join(paths.directory, 'assignment.md');
      if (submitsItself(binding.provider) && existsSync(assignmentPath)) {
        await assertWorkspaceTarget(session, `runtime/executions/${id}/assignment.md`);
        const file = await open(assignmentPath, constants.O_RDWR | constants.O_NOFOLLOW);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('Unsafe worker assignment file');
          const text = await file.readFile('utf8');
          const updated = text.replace(/^- agent_id: .*$/m, () => `- agent_id: ${agentId}`)
            .replace(/^- receive_command: .*$/m, () => `- receive_command: ${nativeReceiveCommand(id, agentId)}`);
          await file.truncate(0);
          await file.write(updated, 0, 'utf8');
        } finally { await file.close(); }
      }
      if (verifiedRebind) {
        const relative = `runtime/executions/${id}/native-binding-repairs.jsonl`;
        await assertWorkspaceTarget(session, relative);
        const file = await open(join(session, 'runtime/executions', id, 'native-binding-repairs.jsonl'), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error('Unsafe native binding repair log');
          await file.writeFile(`${JSON.stringify({ schema_version: 1, execution_id: id, stage_id: input.context?.stage_id || input.skill, parent_session_id: input.context.orchestrator_session_id, previous_agent_id: current.native_agent_id, repaired_agent_id: verifiedRebind.agent_id, child_thread_id: verifiedRebind.thread_id, verified_turns: verifiedRebind.turns.map(({ turn_id, model, reasoning_effort, status }) => ({ turn_id, model, reasoning_effort, status })), verified_at: new Date().toISOString() })}\n`);
        } finally { await file.close(); }
      }
      if (action === 'join') { process.stdout.write(`joined ${id}\n`); process.exit(0); }
      const receive = nativeReceiveCommand(id, agentId);
      // A Codex worker under any other id than the one `start` wrote into its assignment must be told its real command.
      const unexpected = submitsItself(binding.provider) && !(existsSync(join(paths.directory, 'assignment.md')) && agentId === `/root/${codexTaskName(input.context?.stage_id || input.skill, id)}`);
      const next = unexpected ? [
        `The worker does not have this receive_command. Send it to agent ${agentId} now, with that agent_id: ${receive} ${CODEX_RESEND}`,
        `Then ${CODEX_WAIT}.`,
      ] : null;
      process.stdout.write(`${JSON.stringify({ status: 'running', execution_id: id, agent_id: agentId, receive_command: receive, ...(next ? { next } : {}) })}\n`);
      process.exit(0);
    }
    // Recovery and reconciliation are run by the orchestrator conversation of this workflow, whichever provider it uses.
    const orchestrator = orchestratorOf(input.context);
    if ((action === 'recover-interrupted' || action === 'reconcile') && (!orchestrator || orchestrator.provider !== binding.provider || !await isOrchestratorConversation(root, orchestrator))) throw new Error(`${action === 'reconcile' ? 'Reconciliation' : 'Recovery'} requires the original orchestrator conversation`);
    const stageId = input.context?.stage_id || input.skill;
    if (action === 'recover-interrupted') {
      const outcome = await workerEndedOutcome({ root, provider: orchestrator.provider, parentSessionId: orchestrator.sessionId, stageId, entry: current, currentSessionId: orchestrator.sessionId });
      if (outcome?.status !== 'interrupted' || existsSync(paths.files.raw)) {
        process.stdout.write(`${JSON.stringify({ status: 'unchanged', execution_id: id })}\n`);
        process.exit(0);
      }
      action = 'fail';
      opts.reason = outcome.reason;
    }
    if (action === 'reconcile' && orchestrator.provider === 'claude-code') {
      // Claude Code workers have no host agent list to compare with: a worker is only reported ended when its transcript proves it.
      const ended = await workerEndedOutcome({ root, provider: orchestrator.provider, parentSessionId: orchestrator.sessionId, stageId, entry: current, currentSessionId: orchestrator.sessionId });
      if (!ended) {
        process.stdout.write(`${JSON.stringify({ status: 'running', execution_id: id })}\n`);
        process.exit(0);
      }
      action = 'fail';
      opts.reason = ended.reason;
    }
    if (action === 'reconcile') {
      if (!current.native_agent_id) throw new Error('Native subagent binding is unavailable');
      let text = '';
      for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('Native agent status exceeds size limit'); }
      let report;
      try { report = JSON.parse(text); } catch { throw new Error('Native agent status must be a JSON object from the current host'); }
      if (!report || !Array.isArray(report.agents)) throw new Error('Native agent status must contain the current host agent list');
      const expected = current.native_agent_id.startsWith('/') ? current.native_agent_id : `/root/${current.native_agent_id}`;
      const matches = report.agents.filter((item) => item?.agent_name === expected);
      if (matches.length === 1 && ['running', 'pending'].includes(matches[0].agent_status)) {
        process.stdout.write(`${JSON.stringify({ status: 'running', execution_id: id, agent_id: current.native_agent_id })}\n`);
        process.exit(0);
      }
      const { readNativeCodexOutcome } = await import('../../.harness/src/workflow/native-context.mjs');
      const outcome = await readNativeCodexOutcome({ root, parentSessionId: input.context.orchestrator_session_id, stage: current });
      if (matches.length !== 1 && !(matches.length === 0 && outcome?.status === 'interrupted')) {
        process.stdout.write(`${JSON.stringify({ status: 'unknown', execution_id: id, agent_id: current.native_agent_id, reason: 'agent_not_uniquely_reported' })}\n`);
        process.exit(0);
      }
      const hostStatus = matches.length ? matches[0].agent_status : 'interrupted';
      if (hostStatus && typeof hostStatus === 'object' && !Array.isArray(hostStatus) && Object.keys(hostStatus).length === 1 && Object.hasOwn(hostStatus, 'completed') && typeof hostStatus.completed === 'string') {
        if (outcome?.status !== 'completed' || outcome.output !== hostStatus.completed) {
          process.stdout.write(`${JSON.stringify({ status: 'unknown', execution_id: id, agent_id: current.native_agent_id, reason: 'completed_turn_not_verified' })}\n`);
          process.exit(0);
        }
        action = 'finish';
        if (!existsSync(paths.files.raw) && hostStatus.completed.trim()) {
          await assertWorkspaceTarget(session, paths.refs.raw);
          const file = await open(paths.files.raw, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await file.writeFile(hostStatus.completed); } finally { await file.close(); }
        }
      } else if (hostStatus === 'interrupted' || hostStatus && typeof hostStatus === 'object' && !Array.isArray(hostStatus) && Object.keys(hostStatus).length === 1 && (typeof hostStatus.failed === 'string' || typeof hostStatus.error === 'string')) {
        if (outcome?.status !== (hostStatus === 'interrupted' ? 'interrupted' : 'failed')) {
          process.stdout.write(`${JSON.stringify({ status: 'unknown', execution_id: id, agent_id: current.native_agent_id, reason: 'failed_turn_not_verified' })}\n`);
          process.exit(0);
        }
        action = 'fail';
        opts.reason = hostStatus === 'interrupted' ? 'Native agent was interrupted by the host' : outcome.error.slice(0, 4000);
        if (!opts.reason.trim()) throw new Error('Native agent failure reason is empty');
      } else {
        process.stdout.write(`${JSON.stringify({ status: 'unknown', execution_id: id, agent_id: current.native_agent_id, reason: 'unrecognized_host_status' })}\n`);
        process.exit(0);
      }
    }
    if (action === 'fail' || action === 'cancel') {
      await rollbackStageDocumentWrite(root, id, { includeWritten: true });
      const status = action === 'cancel' ? 'cancelled' : 'failed';
      const code = status === 'cancelled' ? 'CANCELLED' : 'EXECUTION_ERROR';
      const beforeTransition = input.skill === 'implement-wrapper' && input.context?.plan_id
        ? () => writeImplementationCheckpoint({ input, status, code, verified: false, reason: opts.reason }) : null;
      try { await recordExecutionState({ root, input, binding, status, code, reason: opts.reason, nativeTerminalAgentId: current.native_agent_id || null, beforeTransition }); }
      catch (error) {
        if (!error.checkpointFailure) throw error;
        await recordExecutionState({ root, input, binding, status: 'failed', code: 'EXECUTION_ERROR', reason: error.message, nativeTerminalAgentId: current.native_agent_id || null });
        throw error;
      }
      await (await import('../../.harness/src/workflow/browser-environment.mjs')).releaseStageBrowserEnvironment(paths.directory);
      process.stdout.write(`${JSON.stringify({ status, execution_id: id, reason: opts.reason })}\n`);
      process.exit(0);
    }
    if (!current.native_agent_id) throw new Error('Native stage must be bound to the actual subagent ID');
    if (action === 'receive') {
      if (!receiveAgentMatches({ bound: current.native_agent_id, given: opts['agent-id'], provider: binding.provider, stageId: input.context?.stage_id || input.skill, executionId: id })) throw new Error('Native subagent binding mismatch');
      let text = '';
      for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('Native output exceeds size limit'); }
      let source = null;
      if (!text.trim()) {
        // The worker's final JSON belongs on standard input. The orchestrator conversation that ran this bare command may
        // instead take it from the bound Codex worker's own transcript; nothing else can stand in for the worker's output.
        const parent = (state.state || state).orchestrator_session_id;
        if (binding.provider !== 'codex' || !parent || process.env.CODEX_THREAD_ID !== parent) throw new Error('Native subagent output is empty');
        const { readNativeCodexSubmission } = await import('../../.harness/src/workflow/native-context.mjs');
        const stageId = input.context?.stage_id || input.skill;
        const workerParent = current.native_agent_session_id || parent;
        const previousParents = (state.state || state).previous_orchestrator_session_ids || [];
        if (workerParent !== parent && !previousParents.includes(workerParent)) throw new Error('Native subagent output is empty');
        const submission = await readNativeCodexSubmission({ root, parentSessionId: workerParent, stage: { ...current, stage_id: stageId } });
        const details = { executionId: id, stageId, agentId: current.native_agent_id };
        if (submission.status === 'completed') { text = submission.output; source = { source: 'native_transcript', thread_id: submission.thread_id }; }
        else if (submission.status === 'completed_without_json' && existsSync(paths.files.raw)) {
          process.stdout.write(`${JSON.stringify({ status: 'already_received', execution_id: id, thread_id: submission.thread_id, next: nativeCommand('finish', id) })}\n`);
          process.exit(0);
        }
        else if (submission.status === 'unavailable') throw new Error('Native subagent output is empty');
        else {
          const kind = { running: 'running', failed: 'failed', interrupted: 'interrupted' }[submission.status] || 'empty';
          const explained = receiveRecoveryError(kind, { ...details, detail: submission.error || (submission.reason || '').replaceAll('_', ' ') });
          if (submission.status === 'completed_without_json') {
            // The worker ended without output: record the execution failed so one relaunch can start, instead of staying running.
            const stageId = input.context?.stage_id || input.skill;
            await recordExecutionState({ root, input, binding, status: 'failed', code: 'EXECUTION_ERROR', reason: 'Native subagent output is empty', nativeTerminalAgentId: current.native_agent_id || null });
            throw Object.assign(new Error('Native subagent output is empty'), { explained: { ...explained, why: 'The worker ended without output and the execution is recorded failed.', next: [launchCommand(stageId, `--feedback '${'The worker ended without output; rerun the stage and return the required JSON result.'}'`)] } });
          }
          throw Object.assign(new Error('Native subagent output is empty'), { explained });
        }
      }
      // Reject malformed submissions while the worker is still present to repair them.
      // `received` must mean the envelope is usable, not merely that bytes were saved.
      const schema = await readSkillSessionJson({ root, session_directory: session, path: paths.refs.schema });
      let format;
      try { text = withIssueQuestions(wrapFlatSubmission(text, schema), paths.directory, id); const parsed = JSON.parse(text); const cancel = workerCancelErrors(parsed) || disallowedRevisionErrors(input.context?.stage_id || input.skill, parsed) || inputMissingErrors(parsed, root) || ownSectionErrors(input.context?.stage_id || input.skill, parsed) || unstartedErrors(parsed, { stageId: input.context?.stage_id || input.skill, directory: paths.directory, draftRoot: input.context?.document_draft_root || join(paths.directory, 'document-drafts', 'workspace') }) || await unverifiedBindingErrors({ root, state, current, binding, value: parsed }); format = cancel ? { valid: false, errors: cancel } : validateOutputFormat(parsed, schema); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        format = { valid: false, errors: [{ path: '$', rule: 'json', expected: 'valid JSON', value: null, message: error.message }] };
      }
      if (!format.valid) {
        process.stdout.write(`${JSON.stringify(formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: format.errors }))}\n`);
        process.exit(1);
      }
      // A question the user could not be shown is corrected by the worker here; found after it ended, it costs a whole new run.
      {
        const submitted = JSON.parse(text), questions = (submitted.result?.questions ?? []).map(({ question_id, ...question }) => question);
        if (questions.length) {
          const { assertQuestionBatch } = await import('../../.harness/src/workflow/questions.mjs');
          const why = await assertQuestionBatch({ session, executionId: id, questions, schema, skill: input.skill, root, request: typeof input.scope === 'string' ? input.scope : null, planSetId: planSetId ?? null }).then(() => null, (error) => error.message);
          if (why) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: [{ path: '$.result.questions', rule: 'dependency', expected: why, value: null, message: why }] });
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: 'question_check', why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
        }
      }
      // A Codex process that stopped running the subagent hook records no helper, so no review can ever be counted.
      let unrecorded = [];
      if (binding.provider === 'codex') {
        const { resolveNativeCodexThread } = await import('../../.harness/src/workflow/native-context.mjs');
        const { unrecordedChildAgents } = await import('../../.harness/src/workflow/hook-liveness.mjs');
        const parentSessionId = current.native_agent_session_id || (state.state || state).orchestrator_session_id;
        const workerThreadId = await resolveNativeCodexThread({ root, parentSessionId, stage: { ...current, stage_id: input.context?.stage_id || input.skill } }).catch(() => null);
        unrecorded = await unrecordedChildAgents({ root, executionId: id, workerThreadId, since: current.started_at });
      }
      const submittedResult = unrecorded.length ? JSON.parse(text) : null;
      const hookDown = submittedResult?.status === 'blocked' && submittedResult.code === 'ENVIRONMENT_UNAVAILABLE';
      if (unrecorded.length && !hookDown) {
        const { HOOK_NOT_RUNNING_GATE, HOOK_NOT_RUNNING_INSTRUCTION } = await import('../../.harness/src/workflow/hook-liveness.mjs');
        const listed = unrecorded.slice(0, 5).map(({ id: childId, role }) => `${childId} (${role || 'no role'})`).join(', ');
        const why = `Unrecorded helpers: ${listed}. ${HOOK_NOT_RUNNING_INSTRUCTION}`;
        const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: [{ path: '$', rule: 'dependency', expected: HOOK_NOT_RUNNING_INSTRUCTION, value: null, message: why }] });
        process.stdout.write(`${JSON.stringify({ ...rejection, gate: HOOK_NOT_RUNNING_GATE, why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
        process.exit(1);
      }
      // The accepted environment block skips the gates below: each asks for evidence that only the hook could record.
      if (!hookDown) {
        if (input.skill === 'frontend-implement') {
          const { screenMockErrors } = await import('../../.harness/src/workflow/screen-mock.mjs');
          const mockErrors = screenMockErrors(input, JSON.parse(text));
          if (mockErrors.length) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: mockErrors.map((message) => ({ path: '$.status', rule: 'screen_mock', expected: 'a screen_mock question', value: null, message })) });
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: 'screen_mock', why: mockErrors[0], next: [mockErrors[0], rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
          const { frontendSelfCheckErrors } = await import('../../.harness/src/workflow/frontend-self-check.mjs');
          const selfErrors = frontendSelfCheckErrors(JSON.parse(text), { directory: input.context?.evidence_directory || join(paths.directory, 'evidence') });
          if (selfErrors.length) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: selfErrors.map((message) => ({ path: '$.result.self_check', rule: 'frontend_self_check', expected: 'complete self_check', value: null, message })) });
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: 'frontend_self_check', why: selfErrors[0], next: [selfErrors[0], rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
        }
        // The worker is present (standard input): the review and decider gates of `finish` run now, so it repairs in place instead of a relaunch.
        // to-ticket's give-up check also reads a result taken from the ended worker's transcript: the runner then resumes
        // that same Codex worker with the rejection (turn-ended nudge) instead of accepting the give-up.
        const documentedCommands = async (raw) => {
          const { documentedCommandRejection } = await import('../../.harness/src/workflow/test-commands.mjs');
          const technology = await readFile(join(root, 'docs/implementation', planSetId, 'technology.md'), 'utf8').catch(() => '');
          return documentedCommandRejection({ technology, raw, root });
        };
        if ((!source || input.skill === 'to-ticket') && binding.provider === 'codex' && ['tactical-design', 'interface', 'to-ticket'].includes(input.skill) && planSetId) {
          if (input.skill === 'to-ticket') {
            const { planSubmissionGate } = await import('../../.harness/src/workflow/plan-submission-gate.mjs');
            const gate = (await planSubmissionGate({ root, planSetId, input, raw: JSON.parse(text) })).rejection;
            if (gate) {
              const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: gate.errors });
              process.stdout.write(`${JSON.stringify({ ...rejection, gate: gate.gate, why: gate.instruction, next: [gate.instruction, rejection.receive_command].filter(Boolean) })}\n`);
              process.exit(1);
            }
          } else {
          const { tacticalSubmissionGate, tacticalReviewRequired, CODEX_REVIEW_INSTRUCTION } = await import('../../.harness/src/workflow/tactical-submission-gate.mjs');
          const submitted = JSON.parse(text);
          let gate = null;
          if (binding.provider === 'codex' && tacticalReviewRequired(input) && submitted.status === 'action_required' && submitted.code === 'REVIEW_REQUIRED') gate = { gate: 'tactical_review_in_execution', stage: input.skill, errors: [{ code: 'REVIEW_REQUIRED_NOT_ALLOWED', message: 'A Codex worker finishes its own tactical review; it does not hand REVIEW_REQUIRED back.' }], instruction: CODEX_REVIEW_INSTRUCTION };
          else {
            gate = (await tacticalSubmissionGate({ root, session, planSetId, executionId: id, input, raw: submitted, phase: 'early' })).rejection
              || (await tacticalSubmissionGate({ root, session, planSetId, executionId: id, input, raw: submitted, phase: 'review' }).catch(() => ({ rejection: null }))).rejection
              || (await tacticalSubmissionGate({ root, session, planSetId, executionId: id, input, raw: submitted, phase: 'consistency' }).catch(() => ({ rejection: null }))).rejection;
          }
          // Name every missing piece at once: a missing test run used to be told only after the reviewers had finished.
          const commands = gate && input.skill === 'interface' ? await documentedCommands(submitted) : null;
          if (commands) gate = { ...gate, errors: [...gate.errors, { path: '$.result.test_runs', message: commands.message }], instruction: `${gate.instruction} Also: ${commands.message}. ${commands.instruction}` };
          if (gate) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: gate.errors });
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: gate.gate, why: gate.instruction, next: [gate.instruction, rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
          }
        }
        // A blocked / DEPENDENCY_INCOMPLETE result that names no valid earlier owner would be refused by `finish` after the worker
        // ended; every stage learns it here while it can still correct the result.
        if (input.skill !== 'tactical-code') {
          const { dependencyOwnerErrors, ticketOwnerErrors, ownFindingHandbackErrors } = await import('../../.harness/src/workflow/stage-reopen.mjs');
          let submittedRaw = null;
          try { submittedRaw = JSON.parse(text); } catch { /* a malformed submission is judged by the schema check */ }
          const ownerErrors = submittedRaw && (dependencyOwnerErrors({ skill: input.skill, raw: submittedRaw }) || await ticketOwnerErrors({ root, input, raw: submittedRaw }) || await ownFindingHandbackErrors({ root, input, raw: submittedRaw }));
          if (ownerErrors) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: ownerErrors });
            const why = ownerErrors.map((error) => error.expected).join('; ');
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: 'dependency_owner_check', why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
        }
        // A worker may not end as failed over check errors its own stage owns: the completion check runs on the current documents and,
        // when it reports errors owned by this stage, the live worker fixes them and submits completed. Accepted after OWN_ERROR_FAILED_LIMIT refusals.
        {
          let failedRaw = null;
          try { failedRaw = JSON.parse(text); } catch { /* a malformed submission is judged by the schema check */ }
          if (failedRaw?.status === 'failed' && failedRaw.code === 'EXECUTION_ERROR' && planSetId) {
            const { evaluateTacticalDesignGate } = await import('../../.harness/src/workflow/domain-model-gate.mjs');
            const { mergedStageId } = await import('../../.harness/src/workflow/worktree-stages.mjs');
            const verdict = await evaluateTacticalDesignGate({ root, input: { ...input, context: { ...input.context, plan_set_id: planSetId } }, envelope: { status: 'completed', code: 'OK' }, draftExecutionId: id }).catch(() => null);
            // A worker that says which items of the user's request it could not finish has told the truth; it is not sent back.
            const { unfinishedItems, userRequest } = await import('../../.harness/src/workflow/request-items.mjs');
            const request = await userRequest({ session, executionId: id, input });
            const honest = request !== null && unfinishedItems(failedRaw).length > 0;
            // A storming step whose roles kept failing is nothing the worker can repair: its command told it to return failed.
            const own = !honest && verdict && !verdict.ok ? verdict.errors.filter((error) => error.code !== 'EVENT_STORMING_OPEN' && (!error.owner_stage || mergedStageId(error.owner_stage) === mergedStageId(input.skill))) : [];
            const counter = join(paths.directory, 'own-error-failed-refusals.json');
            const refused = own.length ? await readFile(counter, 'utf8').then((value) => Number(JSON.parse(value).count) || 0, () => 0) : 0;
            if (own.length && refused < OWN_ERROR_FAILED_LIMIT) {
              await writeFile(counter, `${JSON.stringify({ count: refused + 1 })}\n`);
              const why = 'These check errors are this stage\'s to fix: fix them in this execution and submit completed; failed is not accepted for errors you own.' + (request === null ? '' : ' If you cannot finish what the user asked, submit failed again with those items as not_done in result.request_items; that is accepted.');
              const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose,
                errors: own.map((error) => ({ path: '$.status', rule: 'dependency', expected: 'completed after fixing the check errors', value: error.code, message: `${error.code}: ${error.message}` })) });
              process.stdout.write(`${JSON.stringify({ ...rejection, gate: 'own_check_errors_failed_submission', why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
              process.exit(1);
            }
          }
        }
        // A tactical-code worker that gives up its own tickets, or claims one whose checklist is not finished, learns it here while
        // it can still continue; `finish` checks the same after the worker ended, which costs a whole new worker. A result taken
        // from the transcript of a worker that ended its turn is judged too: the runner then resumes that same worker.
        if (input.skill === 'tactical-code' && planSetId) {
          const submitted = JSON.parse(text);
          const { dependencyOwnerErrors, ticketOwnerErrors } = await import('../../.harness/src/workflow/stage-reopen.mjs');
          const { environmentBlockRejection } = await import('../../.harness/src/workflow/test-commands.mjs');
          const environment = environmentBlockRejection({ root, raw: submitted });
          let errors = dependencyOwnerErrors({ skill: input.skill, raw: submitted }) || await ticketOwnerErrors({ root, input, raw: submitted }), gate = 'ticket_own_work_check', why = errors?.map((error) => error.expected).join('; ');
          if (environment) { errors = [{ path: '$.result.test_runs', rule: 'dependency', expected: environment.message, value: null, message: environment.message }]; gate = environment.gate; why = `${environment.message}. ${environment.instruction}`; }
          if (!errors) {
            const { unexplainedFindings } = await import('../../.harness/src/workflow/handback-gaps.mjs');
            const silent = unexplainedFindings({ input, raw: submitted });
            const { handbackReviewRejection } = await import('../../.harness/src/workflow/handback-review.mjs');
            const spawnFailed = async () => {
              const { loadRecoveryPort } = await import('../../.harness/src/providers/workflow-recovery.mjs');
              const state = JSON.parse(await readFile(join(session, 'runtime/orchestrator/state.json'), 'utf8'));
              return await (await loadRecoveryPort(state.orchestrator_provider))?.spawnAgentFailed?.({ root, state, entry: current }) ?? null;
            };
            const review = silent.length ? { gate: 'handback_findings_check', message: `no reason is given for the open findings ${silent.map(({ id, text }) => `${id} (${text})`).join('; ')}`, instruction: 'Finish them, or report each in result.ticket_progress with state remaining and, in notes, what is done, what is left and which document sentence or code stands in the way. The next run starts from these notes.' }
              : await (await import('../../.harness/src/workflow/prerequisite-gaps.mjs')).droppedGapRejection({ root, input, raw: submitted })
                ?? await (await import('../../.harness/src/workflow/deferral-owners.mjs')).deferralOwnerRejection({ root, input, raw: submitted })
                ?? await handbackReviewRejection({ root, input, raw: submitted, spawnFailed: await spawnFailed().catch(() => null) });
            if (review) { errors = [{ path: '$.result', rule: 'dependency', expected: review.message, value: null, message: review.message }]; gate = review.gate; why = `${review.message}. ${review.instruction}`; }
          }
          if (!errors && submitted.status === 'completed' && submitted.code === 'OK') {
            const { recordTicketFinish, ticketBatchRejection } = await import('../../.harness/src/workflow/ticket-ledger.mjs');
            const { checklistRejection } = await import('../../.harness/src/workflow/ticket-checklist.mjs');
            const decisions = await recordTicketFinish({ root, planSetId, input, raw: submitted, executionId: id, record: false });
            const open = decisions.filter((decision) => !decision.ok);
            const batch = input.context?.plan_ids ? ticketBatchRejection({ root, input, raw: submitted, decisions }) : null;
            if (batch) {
              errors = batch.errors.map(({ message }) => ({ path: '$.result', rule: 'dependency', expected: message, value: null, message })); gate = batch.gate; why = [batch.errors[0].message, batch.instruction].filter(Boolean).join('. ');
            } else if (open.length) {
              const { message, instruction } = checklistRejection(open);
              errors = [{ path: '$.result.ticket_progress', rule: 'dependency', expected: message, value: null, message }]; gate = 'ticket_checklist_check'; why = instruction;
            } else if (submitted.result?.commit_request) {
              const { assertNewFilesRequested } = await import('../../.harness/src/workflow/stage-commit.mjs');
              const omitted = await assertNewFilesRequested(root, input, submitted.result.commit_request.paths || [], submitted.result.completed_plan_ids).then(() => null, (error) => { if (!error.omittedFiles) throw error; return error; });
              if (omitted) { errors = [{ path: '$.result.commit_request.paths', rule: 'dependency', expected: omitted.message, value: null, message: omitted.message }]; gate = 'commit_request_completeness_check'; why = omitted.message; }
            }
          }
          if (errors) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors });
            process.stdout.write(`${JSON.stringify({ ...rejection, gate, why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
        }
        if (input.skill === 'interface' && planSetId) {
          const rejected = await documentedCommands(JSON.parse(text));
          if (rejected) {
            const rejection = formatErrorResult({ executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose, errors: [{ path: '$.result.test_runs', rule: 'dependency', expected: rejected.message, value: null, message: rejected.message }] });
            const why = `${rejected.message}. ${rejected.instruction}`;
            process.stdout.write(`${JSON.stringify({ ...rejection, gate: rejected.gate, why, next: [why, rejection.receive_command].filter(Boolean) })}\n`);
            process.exit(1);
          }
        }
      }
      const { hookDownMarker, HOOK_NOT_RUNNING_GATE } = await import('../../.harness/src/workflow/hook-liveness.mjs');
      if (hookDown) await writeFile(hookDownMarker(root, id), `${JSON.stringify({ gate: HOOK_NOT_RUNNING_GATE, children: unrecorded.slice(0, 5) })}\n`, { mode: 0o600 });
      else await rm(hookDownMarker(root, id), { force: true });
      await assertWorkspaceTarget(session, paths.refs.raw);
      const file = await open(paths.files.raw, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1) throw new Error('Native output must be a regular unshared file');
        await file.truncate(0);
        await file.writeFile(text);
      } finally { await file.close(); }
      if (['tactical-code', 'interface'].includes(input.skill)) try { (await import('../../.harness/src/workflow/test-commands.mjs')).recordTestCommands({ root, executionId: id, raw: JSON.parse(text) }); } catch { /* a hint for later workers */ }
      process.stdout.write(`${JSON.stringify({ status: 'received', execution_id: id, ...(source || {}) })}\n`);
      process.exit(0);
    }
    const preparingReview = reviewedDocuments(input.skill) && !existsSync(paths.files.raw);
    if (preparingReview && binding.provider === 'claude-code' && await printClaudeReviewHandoff({ root, input, planSetId, current })) process.exit(0);
    // No output file: the bound worker has not submitted. Say so before any check that needs its finished turn.
    if (!existsSync(paths.files.raw)) {
      process.stdout.write(`${JSON.stringify(outputMissingResult({ executionId: id, agentId: current.native_agent_id, errors: [{ path: '$', rule: 'required', expected: 'output file', value: null, missing: true }], schemaPath: paths.files.schema, outputPath: paths.files.raw }))}\n`);
      process.exit(1);
    }
    if (binding.provider === 'codex' && input.context?.requested_stage_binding) {
      const { refreshNativeCodexAttestation } = await import('../../.harness/src/workflow/native-context.mjs');
      const target = { root, parentSessionId: input.context.orchestrator_session_id, stage: { ...current, stage_id: input.context?.stage_id || input.skill } };
      const observed = await refreshNativeCodexAttestation(target);
      if (observed.status !== 'captured') throw new Error(`Requested stage binding cannot be verified: native attestation ${observed.reason || observed.status}`);
      const mismatches = observed.turns.filter((turn) => turn.status !== 'completed' || turn.model !== binding.model || turn.reasoning_effort !== binding.reasoning_effort);
      if (!observed.turns.length || mismatches.length) {
        const actual = observed.turns.map((turn) => `${turn.model || 'unknown'}/${turn.reasoning_effort || 'unknown'} (${turn.status})`).join(', ') || 'no completed turn metadata';
        throw new Error(`Requested stage binding mismatch: expected ${binding.model}/${binding.reasoning_effort}, observed ${actual}`);
      }
    }
    const schema = await readSkillSessionJson({ root, session_directory: session, path: paths.refs.schema });
    let format, raw;
    try { raw = await readSkillSessionJson({ root, session_directory: session, path: paths.refs.raw }); const cancel = workerCancelErrors(raw) || disallowedRevisionErrors(input.context?.stage_id || input.skill, raw) || inputMissingErrors(raw, root) || ownSectionErrors(input.context?.stage_id || input.skill, raw) || await unverifiedBindingErrors({ root, state, current, binding, value: raw }); format = cancel ? { valid: false, errors: cancel } : validateOutputFormat(raw, schema); }
    catch (error) {
      if (error.code === 'ENOENT') format = { valid: false, errors: [{ path: '$', rule: 'required', expected: 'output file', value: null, missing: true }] };
      else if (error instanceof SyntaxError) format = { valid: false, errors: [{ path: '$', rule: 'json', expected: 'valid JSON', value: null, message: error.message }] };
      else throw error;
    }
    const formatDetails = { executionId: id, agentId: current.native_agent_id, schemaPath: paths.files.schema, outputPath: paths.files.raw, verbose };
    if (!format.valid) { process.stdout.write(`${JSON.stringify(formatErrorResult({ ...formatDetails, errors: format.errors }))}\n`); process.exit(1); }
    // A handback rerun of an owner ticket that owns none of the named contracts has nothing to add, whatever the worker
    // returned: the runner settles it as completed without a commit and the blocked ticket gets the finding (gate below).
    if (input.skill === 'tactical-code' && input.context?.required_commit && !raw.result?.commit_request && !(raw.status === 'completed' && raw.code === 'OK')) {
      const { misattributedHandback } = await import('../../.harness/src/workflow/stage-reopen.mjs');
      const wrong = await misattributedHandback({ root, input }).catch(() => null);
      if (wrong) raw = { ...raw, status: 'completed', code: 'OK', result: { ...raw.result, summary: `${wrong.feedback} (settled by the runner; worker reported ${raw.status}/${raw.code}: ${String(raw.result?.summary || '').slice(0, 600)})`, questions: [], commit_request: null, owner_stage: null, owner_ticket: null, dependency_gap: null, ...(input.context.plan_ids ? { completed_plan_ids: input.context.plan_ids } : {}), ...(raw.result && 'missing_contracts' in raw.result ? { missing_contracts: [] } : {}), ...(raw.result && 'other_dependency_gaps' in raw.result ? { other_dependency_gaps: [] } : {}) } };
      if (wrong) await writeFile(paths.files.raw, `${JSON.stringify(raw, null, 2)}\n`);
    }
    // Codex runs the SubagentStop hook before it appends the worker's task_complete, so the hook-time attestation of every
    // finished worker lacks its completed turn. The submitted worker has ended by now: record the completed turn from its
    // transcript (an execution with a requested model and effort did this above and blocks on a mismatch; the others only
    // gain telemetry, so a failure here never stops the stage).
    if (binding.provider === 'codex' && !input.context?.requested_stage_binding && input.context?.orchestrator_session_id) {
      const { refreshNativeCodexAttestation } = await import('../../.harness/src/workflow/native-context.mjs');
      await refreshNativeCodexAttestation({ root, parentSessionId: input.context.orchestrator_session_id, stage: { ...current, stage_id: input.context?.stage_id || input.skill } }).catch(() => null);
    }
    // A blocked / DEPENDENCY_INCOMPLETE result of a later flow stage must name the earlier stage that owns the gap, so the
    // orchestrator can reopen it by itself. The stage stays running and the subagent corrects its output.
    const { dependencyOwnerErrors, ownFindingHandbackErrors, staleStages, ticketOwnerErrors } = await import('../../.harness/src/workflow/stage-reopen.mjs');
    const ownerErrors = dependencyOwnerErrors({ skill: input.skill, raw }) || await ticketOwnerErrors({ root, input, raw }) || await ownFindingHandbackErrors({ root, input, raw });
    if (ownerErrors) { process.stdout.write(`${JSON.stringify(formatErrorResult({ ...formatDetails, errors: ownerErrors }))}\n`); process.exit(1); }
    if (input.skill === 'frontend-implement') {
      const { screenMockErrors } = await import('../../.harness/src/workflow/screen-mock.mjs');
      const mockErrors = screenMockErrors(input, raw);
      if (mockErrors.length) { process.stdout.write(`${JSON.stringify({ ...formatErrorResult({ ...formatDetails, errors: mockErrors.map((message) => ({ path: '$.status', rule: 'screen_mock', expected: 'a screen_mock question', value: null, message })) }), gate: 'screen_mock', why: mockErrors[0] })}\n`); process.exit(1); }
      const { frontendSelfCheckErrors } = await import('../../.harness/src/workflow/frontend-self-check.mjs');
      const selfErrors = frontendSelfCheckErrors(raw, { directory: input.context?.evidence_directory || join(paths.directory, 'evidence') });
      if (selfErrors.length) { process.stdout.write(`${JSON.stringify({ ...formatErrorResult({ ...formatDetails, errors: selfErrors.map((message) => ({ path: '$.result.self_check', rule: 'frontend_self_check', expected: 'complete self_check', value: null, message })) }), gate: 'frontend_self_check', why: selfErrors[0] })}\n`); process.exit(1); }
    }
    // Snapshot the coverage before any rejection, so a later submission or run can carry it after the worker rewrote its output.
    let carried = null;
    if (input.skill === 'tactical-design' && raw.result && planSetId) {
      const { loadCarriedCoverage, mergeRuleCoverage, planSetDocument, RULE_COVERAGE_SNAPSHOT } = await import('../../.harness/src/workflow/domain-model-gate.mjs');
      carried = await loadCarriedCoverage({ root, session_directory: session, stages: nativeStages, executionId: id });
      if (raw.result.rule_coverage?.length) {
        const requirements = await planSetDocument(root, planSetId, 'requirements.md', id).then((document) => document.text, () => null);
        const rule_coverage = requirements == null ? raw.result.rule_coverage : mergeRuleCoverage({ requirements, coverage: raw.result.rule_coverage, previous: carried?.coverage });
        await writeFile(join(paths.directory, RULE_COVERAGE_SNAPSHOT), `${JSON.stringify({ rule_coverage }, null, 2)}\n`);
      }
    }
    const { assertTacticalRequirementsReadOnly, clearUntrackedBaseline, commitCredit, commitStageRequest, commitWorkflowDocuments } = await import('../../.harness/src/workflow/stage-commit.mjs');
    await assertTacticalRequirementsReadOnly(root, input);
    await rollbackStageDocumentWrite(root, id);
    let writtenBatch = null;
    const rejectDraft = async (details) => {
      // A confirmed-ended worker cannot take more input: record the execution failed and relaunch it once with the gate error.
      const ended = orchestrator ? await workerEndedOutcome({ root, provider: orchestrator.provider, parentSessionId: orchestrator.sessionId, stageId: input.context?.stage_id || input.skill, entry: current, currentSessionId: orchestrator.sessionId }).catch(() => null) : null;
      if (ended) {
        await recordExecutionState({ root, input, binding, status: 'failed', code: 'EXECUTION_ERROR', reason: `${details.gate}: ${details.instruction || ''}`, nativeTerminalAgentId: current.native_agent_id || null });
        details = { ...details, relaunchStageId: input.context?.stage_id || input.skill };
      }
      await printGateError({ session, paths, executionId: id, ...details });
      process.exit(1);
    };
    // A gap returned from an unfinished independent review (shards without a reviewer, ids the reviewer did not finish) is
    // not a design gap: the stage finishes its review first, so an earlier owner is reopened only for verified findings.
    // Unfinished invariant decider shares are rejected the same way. `receive` runs the same gate while the worker is present.
    const earlyGate = (await import('../../.harness/src/workflow/tactical-submission-gate.mjs')).tacticalSubmissionGate({ root, session, planSetId, executionId: id, input, raw, phase: 'early' });
    if ((await earlyGate).rejection) await rejectDraft((await earlyGate).rejection);
    if (input.skill === QUICK_FIX_STAGE && isQuickFixRequest(input.scope)) {
      const baseline = await readSkillSessionJson({ root, session_directory: session, path: 'runtime/orchestrator/quick-fix-baseline.json' });
      const issues = quickFixResultErrors({ baseline, current: quickFixWorkspaceSnapshot(root), envelope: raw });
      if (raw.status === 'completed') {
        try {
          await assertQuickFixTestEvidence({ executionId: id, artifacts: raw.result?.artifacts, readArtifact: (artifact) => readSkillSessionJson({ root, session_directory: session, path: artifact.path }).then(JSON.stringify) });
        } catch (error) { issues.push(error.message); }
      }
      if (issues.length) await rejectDraft({ gate: 'quick_fix_scope_check', stage: input.skill,
        errors: issues.map((message) => ({ code: 'QUICK_FIX_SCOPE', message })),
        instruction: 'Preserve user edits. Supply the required test evidence and exact change set, or safely leave the original code untouched and submit blocked / FULL_WORKFLOW_REQUIRED.' });
    }
    // A draft outside the stage's own documents is a worker mistake: return it to the same worker as one gate rejection.
    const rejectSubmission = (error) => rejectDraft({ gate: 'stage_document_submission_check', stage: input.skill, errors: [{ code: error.submission.code, message: error.message }],
      instruction: `${error.message}. Fix this in your draft root or result, then submit again.` });
    const ownershipPlanIds = input.context?.plan_ids || (input.context?.plan_id ? [input.context.plan_id] : []);
    const unowned = await unownedStageDrafts(root, input.skill, planSetId, id, { planIds: ownershipPlanIds }).catch((error) => { if (!error.submission) throw error; return rejectSubmission(error); });
    if (unowned.length) await rejectDraft({ gate: 'stage_document_ownership_check', stage: input.skill, errors: unowned.map((item) => withFix({ code: 'UNOWNED_STAGE_DOCUMENT', why: `${item.path} is owned by stage ${item.owner_stages.join(', ') || 'none'}`, fix: `Delete ${item.path} from your draft root`, ...item })), instruction: unownedDraftInstruction(input.skill, unowned) });
    // ADR-016 D2: documents written directly since start must be this stage's own.
    const changedElsewhere = unownedStageChanges(root, input.skill, planSetId, join(paths.directory, 'document-baseline.json'), { planIds: ownershipPlanIds });
    if (changedElsewhere.length) await rejectDraft({ gate: 'stage_document_ownership_check', stage: input.skill,
      errors: changedElsewhere.map((item) => withFix({ code: 'UNOWNED_STAGE_DOCUMENT', why: `${item.path} changed during this stage but is owned by stage ${item.owner_stages.join(', ')}`, fix: `Restore ${item.path} to its state before this stage, keep the change inside the documents stage ${input.skill} owns, or return blocked / DEPENDENCY_INCOMPLETE with owner_stage ${item.owner_stages[0]}`, ...item })),
      instruction: `Stage ${input.skill} changed documents owned by other stages: ${changedElsewhere.map((item) => item.path).join(', ')}. Restore them, then submit again.` });
    // A reopened design stage may change only the rows in its reopen scope (no scope in the input means no lock).
    if (raw.status === 'completed' && input.context?.reopen_scope?.ids?.length) {
      const { reopenScopeViolations, scopeExtensionsOf, scopeExtensionsFile } = await import('../../.harness/src/workflow/reopen-scope.mjs');
      const declared = scopeExtensionsOf(raw);
      const { recordFormatNotes } = await import('../../.harness/src/workflow/format-notes.mjs');
      recordFormatNotes(root, id, declared.errors.map((why) => ({ gate: 'reopen_scope_check', code: 'SCOPE_EXTENSION_INVALID', why, path: null, line: null })));
      if (declared.extensions.length) await writeFile(join(dirname(await (await import('../../.harness/src/workflow/execution-input.mjs')).executionInputAbsolutePath(root, id)), scopeExtensionsFile), `${JSON.stringify(declared.extensions, null, 2)}\n`);
      const outside = reopenScopeViolations({ root, input, baselinePath: join(paths.directory, 'document-baseline.json'), extensions: declared.extensions });
      recordFormatNotes(root, id, outside.slice(0, 40).map((v) => ({ gate: 'reopen_scope_check', code: 'REOPEN_SCOPE_EXCEEDED', why: `${v.path}:${v.line} ${v.id ? `row ${v.id}` : `section ${v.section}`} changed outside the reopen scope`, path: v.path, line: v.line })));
    }
    // Compat: an execution started before ADR-016 D2 may still hold a draft batch or draft root; the batch pipeline below applies
    // those drafts once. With direct writes there are no drafts and stageDocumentBatch returns null.
    if (stageCovers(input.skill, 'stakeholder-analysis')) await (await import('../../.harness/src/workflow/stakeholder-analysis-gate.mjs')).refreshDiscussionSections({ root, input, planSetId, draftExecutionId: id, completed: raw.status === 'completed' });
    if (input.skill === 'requirements' && planSetId && raw.status === 'completed' && raw.code === 'OK') (await import('../../.harness/src/workflow/requirements-document-gate.mjs')).markDraftFixed({ root, executionId: id, planSetId });
    const batch = await stageDocumentBatch({ root, input, envelope: raw, planSetId, binding, workerId: current.native_agent_id, allowInline: Boolean(schema.properties.result.properties.artifact_contents) })
      .catch((error) => { if (!error.submission) throw error; return rejectSubmission(error); });
    writtenBatch = batch;
    // stakeholder-analysis is accepted (its questions or its completion) only when the requester's features are recorded as settled
    // and no anchored persona candidate was dropped as out of scope. A rejection leaves the stage running for the same subagent.
    // The four deterministic gates read independent inputs (none depends on another gate's output), so their failures are collected
    // into one rejection. The first failure stays the top-level gate and errors; the others follow in additional_rejections.
    // A gate that throws after an earlier failure was collected still returns that rejection instead of losing it.
    const deterministicFailures = [];
    try {
      // stakeholder-analysis is accepted (its questions or its completion) only when the requester's features are recorded as settled
      // and no anchored persona candidate was dropped as out of scope. A rejection leaves the stage running for the same subagent.
      const { evaluateStakeholderAnalysisGate, stakeholderAnalysisFailureInstruction } = await import('../../.harness/src/workflow/stakeholder-analysis-gate.mjs');
      const analysisGate = await evaluateStakeholderAnalysisGate({ root, input, envelope: raw, draftExecutionId: id });
      if (analysisGate && !analysisGate.ok) {
        deterministicFailures.push({ gate: 'stakeholder_analysis_check', stage: analysisGate.stage, errors: analysisGate.errors, instruction: stakeholderAnalysisFailureInstruction(analysisGate) });
      }
      // Check BIZ field shape and, at requirements completion, the rule, exception and acceptance entries.
      const { evaluateRequirementsDocumentGate, requirementsDocumentFailureInstruction } = await import('../../.harness/src/workflow/requirements-document-gate.mjs');
      const documentGate = await evaluateRequirementsDocumentGate({ root, input, envelope: raw, draftExecutionId: id });
      if (documentGate && !documentGate.ok) {
        deterministicFailures.push({ gate: 'requirements_document_check', stage: documentGate.stage, errors: documentGate.errors, instruction: requirementsDocumentFailureInstruction(documentGate) });
      }
      // Check the whole design when tactical-design finishes, before committing anything.
      const { evaluateTacticalDesignGate, gateFailureInstruction } = await import('../../.harness/src/workflow/domain-model-gate.mjs');
      // The gate checks the merged coverage against the current document, and harness-result records it from the raw file.
      if (carried && raw.status === 'completed' && raw.code === 'OK') {
        const { mergeRuleCoverage, planSetDocument, readContextDesign } = await import('../../.harness/src/workflow/domain-model-gate.mjs');
        const { TACTICAL_DESIGN_DOCUMENT } = await import('../../.harness/src/workflow/worktree-stages.mjs');
        const [requirements, design] = await Promise.all(['requirements.md', TACTICAL_DESIGN_DOCUMENT].map((name) => planSetDocument(root, planSetId, name, id).then((document) => document.text, () => null)));
        if (requirements != null) {
          const merged = mergeRuleCoverage({ requirements, coverage: raw.result.rule_coverage, previous: carried.coverage, contexts: design == null ? null : readContextDesign(design) });
          if (merged !== raw.result.rule_coverage) { raw.result.rule_coverage = merged; await writeFile(paths.files.raw, `${JSON.stringify(raw, null, 2)}\n`); }
        }
      }
      const gate = await evaluateTacticalDesignGate({ root, input, envelope: raw, draftExecutionId: id });
      if (gate && !gate.ok) {
        deterministicFailures.push({ gate: 'domain_model_check', stage: gate.stage, errors: gate.errors, instruction: gateFailureInstruction({ ...gate, carry_source: carried?.execution_id }) });
      }
      // The last implementation-design stage (tactical-data) is accepted as completed only when the design freezes: nothing in api.md,
      // data.md or ui-handoff.md adds scope, and every requirement is covered. A rejection leaves the stage running; an error of an
      // earlier stage's document makes the stage return blocked / DEPENDENCY_INCOMPLETE naming that owner.
      const { evaluateDesignFreezeGate, freezeFailureInstruction } = await import('../../.harness/src/workflow/design-freeze-gate.mjs');
      const freeze = await evaluateDesignFreezeGate({ root, input, envelope: raw, draftExecutionId: id });
      if (freeze && !freeze.ok) {
        const freezeInstruction = input.skill === 'interface' && input.context?.tactical_contract_review_required
          ? `${freezeFailureInstruction(freeze)} 이 gate를 통과하면 fresh \`tactical_contract_reviewer\`가 현재 초안과 소스를 검토한다. 그 뒤 data.md를 고치면 리뷰가 STALE이 되므로, 지금 \`저장 인터페이스\` 이름과 근거 ID까지 설계 문서와 대조해 한 번에 고친다.`
          : freezeFailureInstruction(freeze);
        deterministicFailures.push({ gate: 'design_freeze_check', stage: freeze.stage, errors: freeze.errors, instruction: freezeInstruction });
      }
      // ADR-016 D14: to-ticket completes only with a valid tickets.json.
      const { evaluateTicketsJsonGate } = await import('../../.harness/src/workflow/tickets-json.mjs');
      const ticketsGate = await evaluateTicketsJsonGate({ root, input, envelope: raw, planSetId });
      const { addendumGate } = await import('../../.harness/src/workflow/e2e-addendum.mjs');
      const addendum = addendumGate({ root, planSetId });
      if (addendum && !addendum.ok) deterministicFailures.push({ gate: 'e2e_addendum_check', stage: addendum.stage, errors: addendum.errors, instruction: 'E2E addendum: existing ticket documents and tickets.json entries must stay unchanged. Restore them, then submit again.' });
      if (ticketsGate && !ticketsGate.ok) {
        deterministicFailures.push({ gate: 'tickets_json_check', stage: ticketsGate.stage, errors: ticketsGate.errors, instruction: `Stage to-ticket must leave a valid docs/plans/${planSetId}/tickets.json. Fix every finding, then submit again.` });
      }
    } catch (error) {
      if (!deterministicFailures.length) throw error;
    }
    // A continuation that asks again may ask follow-on questions freely; only one round of late questions per chain passes (ADR-015 §3).
    let convergenceForCommit = null;
    if (!deterministicFailures.length) {
      const allowLate = opts['allow-late-questions'], asDefaults = opts['late-questions-as-defaults'];
      if ([allowLate, asDefaults].some((value) => value !== undefined && value !== 'true') || (allowLate && asDefaults)) throw new Error('Invalid native stage arguments');
      const { evaluateQuestionConvergenceGate, lateQuestionsRefusal, questionConvergenceInstruction } = await import('../../.harness/src/workflow/question-convergence.mjs');
      const convergence = await evaluateQuestionConvergenceGate({ root, input, envelope: raw, allowLate: allowLate === 'true' });
      convergenceForCommit = convergence;
      if (convergence && !convergence.ok) {
        // The user, not the worker, decides: without their choice finish stops for the orchestrator and keeps the output in place.
        if (asDefaults !== 'true') {
          const explained = lateQuestionsRefusal(convergence, nativeCommand('finish', id), { runnerOwned: Boolean(process.env.HARNESS_RUNNER_FINISH) || existsSync(nextLaunchPath(root, id)) });
          throw Object.assign(new Error(explained.error), { explained });
        }
        deterministicFailures.push({ gate: 'question_convergence_check', stage: convergence.stage, errors: [convergence.error], instruction: questionConvergenceInstruction(convergence) });
      }
    }
    if (deterministicFailures.length) {
      const [first, ...rest] = deterministicFailures;
      await rejectDraft({ ...first, ...(rest.length ? { additional_rejections: rest } : {}) });
    }
    // tactical-design and interface complete only after a fresh independent review (shared with `receive`, which runs it while the worker is present).
    const reviewGate = await (await import('../../.harness/src/workflow/tactical-submission-gate.mjs')).tacticalSubmissionGate({ root, session, planSetId, executionId: id, input, raw, phase: 'review' });
    if (reviewGate.rejection) await rejectDraft(reviewGate.rejection);
    if (reviewGate.review?.ok) {
      if (reviewGate.review.findings.length) raw.result.review_followups = reviewGate.review.findings;
      else delete raw.result.review_followups;
      await writeFile(paths.files.raw, `${JSON.stringify(raw, null, 2)}\n`);
    }
    // After the independent tactical contract review passes, a read-only design consistency sweep checks the frozen design documents for
    // contradictions, wrong citations and decisions not carried into other documents. Recorded decisions return as one batched revision;
    // undecided conflicts and a second round with conflicts return a USER_DECISION_REQUIRED batch (at most two rounds per approval).
    if (input.skill === 'interface' && raw.status === 'completed' && raw.code === 'OK' && input.context?.tactical_contract_review_required) {
      const { designConsistencySweep, sweepReviseInstruction } = await import('../../.harness/src/workflow/design-consistency-sweep.mjs');
      const sweep = await designConsistencySweep({ root, planSetId, executionId: id });
      if (!sweep.ok) {
        const instruction = sweep.reason === 'REVISE'
          ? sweepReviseInstruction(sweep.conflicts)
          : sweep.reason === 'USER_DECISION_REQUIRED'
            ? 'Return a waiting USER_DECISION_REQUIRED batch with one question per undecided conflict, using its options. Do not choose for the user.'
            : 'Run the fresh design_consistency_reviewer on the current design draft and source, then finish this stage again.';
        await rejectDraft({ gate: 'design_consistency_check', stage: input.skill, errors: [{ code: sweep.reason, reason: sweep.reason, message: sweep.message, conflicts: sweep.conflicts, dropped: sweep.dropped }], instruction });
      }
    }
    if (input.skill === 'to-ticket' && raw.status === 'completed' && raw.code === 'OK') {
      try { await (await import('../../.harness/src/workflow/tactical-contract-review.mjs')).assertCurrentTacticalContractReview({ root, state: state.state || state, planSetId });  await (await import('../../.harness/src/workflow/design-consistency-sweep.mjs')).resetDesignSweep(root); }
      catch (error) {
        if (!error.message.startsWith('DESIGN_NOT_FROZEN:')) throw error;
        await rejectDraft({ gate: 'tactical_contract_review', stage: input.skill, errors: [{ code: 'TACTICAL_CONTRACT_REVIEW_STALE', owner_stage: 'interface', message: error.message }], instruction: 'Return blocked / DEPENDENCY_INCOMPLETE with owner_stage interface and dependency_gap explaining that the reviewed design/source changed. Do not edit the design. The orchestrator reopens interface for this blocked execution and revalidates downstream stages.' });
      }
    }
    if (!writtenBatch && binding.provider === 'claude-code' && input.context?.plan_set_id && reviewedDocuments(input.skill)) {
      const { assertNoUnrecordedNativeReview } = await import('../../.harness/src/workflow/review-attempts.mjs');
      const prefix = input.skill === 'to-ticket' ? 'plan' : 'contracts';
      const scope = `${prefix}-${input.context.plan_set_id}`;
      await assertNoUnrecordedNativeReview({ root, scope });
    }
    if (writtenBatch && raw.status === 'completed' && reviewedDocuments(input.skill)) {
      const { assertNoRogueReviewer } = await import('../../.harness/src/workflow/stage-runtime.mjs');
      let review;
      try {
        await assertNoRogueReviewer({ root, session, input });
        if (binding.provider === 'claude-code') await (await import('../../.harness/src/workflow/review-attempts.mjs')).assertNoUnrecordedNativeReview({ root, scope: reviewScope(input.skill, planSetId) });
        review = input.skill === 'to-ticket'
          ? await (await import('../../.harness/src/workflow/plan-review.mjs')).inspectPlanSet({ root, planSetId, phase: 'planning', executionId: id })
          : await (await import('../../.harness/src/workflow/contract-review.mjs')).inspectContractReview({ root, planSetId, executionId: id });
      } catch (error) { review = { status: 'blocked', reason: 'REVIEW_REQUIRED', details: { problem: error.message } }; }
      if (review.status !== 'pass') await rejectDraft({ gate: 'document_review_check', stage: input.skill, errors: [{ code: review.reason || 'REVIEW_REQUIRED', message: review.details?.problem || 'The authored document batch has no current passing native review' }], instruction: 'Return the review result to the owning stage. The submitted output was archived and the composed documents are preserved. Finish the independent review against the current draft before resubmitting.' });
    }
    // ADR-017 D2: ledger and checkpoint for every tactical-code result, before any rejection can discard the work.
    let ticketDecisions = null;
    if (input.skill === 'tactical-code' && planSetId) ticketDecisions = await (await import('../../.harness/src/workflow/ticket-ledger.mjs')).recordTicketFinish({ root, planSetId, input, raw, executionId: id });
    // A ticket deferred to a completed ticket: the reviewed findings resume that owner before the deferred ticket runs again.
    if (input.skill === 'tactical-code' && planSetId && raw.status !== 'blocked') await (await import('../../.harness/src/workflow/handback-review.mjs')).queueDeferredHandbacks({ root, input, raw }).catch(() => []);
    // A ticket deferred to a design stage waits for that stage like a blocked design handback (harness.mjs reopens it).
    if (input.skill === 'tactical-code' && planSetId && raw.status !== 'blocked') await (await import('../../.harness/src/workflow/deferral-owners.mjs')).recordDesignDeferrals({ root, input, raw, session }).catch(() => []);
    if (input.context?.plan_ids && raw.status === 'completed' && raw.code === 'OK') {
      const { ticketBatchRejection } = await import('../../.harness/src/workflow/ticket-ledger.mjs');
      const rejected = ticketBatchRejection({ root, input, raw, decisions: ticketDecisions });
      if (rejected) await rejectDraft({ stage: input.skill, ...rejected });
    }
    const { applyDomainSync, assertStageDomainSync, prepareStageDomainSync } = await import('../../.harness/src/domain/sync.mjs');
    const domainPlan = raw.status === 'completed' && raw.code === 'OK'
      ? await prepareStageDomainSync(root, input, writtenBatch ? id : null) : null;
    if (writtenBatch?.mode === 'author') await persistAuthoredBatch(root, writtenBatch);
    if (writtenBatch) await writeStageDocumentBatch({ root, batch: writtenBatch, planSetId, skill: input.skill });
    // A ticket is credited by its implementation commit. Accepting a completed run that commits nothing for an
    // uncredited ticket would make the orchestrator dispatch the same ticket again without end.
    const ticketId = input.context?.plan_id;
    let landedCredit = null;
    if (input.skill === 'tactical-code' && ticketId && raw.status === 'completed' && raw.code === 'OK' && !raw.result?.commit_request) {
      const { implementedTickets } = await import('../../.harness/src/workflow/tactical-tickets.mjs');
      const { readRequirementsJson, readTicketsJson, ticketDone } = await import('../../.harness/src/workflow/tickets-json.mjs');
      // A rerun for a handed-back gap (required_commit) must commit even though the ticket is already credited.
      let credited = !input.context.required_commit && (await implementedTickets({ root, session, planSetId })).has(ticketId);
      // ADR-016 D14: a ticket whose BIZ items all pass is complete without a commit of its own.
      if (!credited && !input.context.required_commit) {
        const ticket = (await readTicketsJson(root, planSetId))?.tickets?.find((item) => item.id === ticketId);
        const requirements = ticket ? await readRequirementsJson(root, planSetId) : null;
        credited = Boolean(requirements && ticketDone(ticket, requirements));
      }
      // A handback rerun that commits nothing is accepted when the runner verifies the owner never owned the named contracts;
      // the blocked ticket is redispatched through readiness with the feedback.
      if (!credited && input.context.required_commit) {
        const { misattributedHandback, recordMisattributedFeedback } = await import('../../.harness/src/workflow/stage-reopen.mjs');
        const mis = await misattributedHandback({ root, input }).catch(() => null);
        if (mis) { await recordMisattributedFeedback({ root, planSetId, blockedId: mis.blockedId, feedback: mis.feedback }); credited = true; }
      }
      if (!credited) {
        const decision = (ticketDecisions || []).find((d) => d.ticket === ticketId);
        const { landedPaths } = await import('../../.harness/src/workflow/ticket-ledger.mjs');
        const landed = landedPaths({ root, planSetId, ticketId });
        if (landed.length && decision?.ok && !decision.deferred) {
          const staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: root }).status !== 0;
          if (!staged) {
            const shas = [...new Set(landed.map((path) => spawnSync('git', ['log', '-1', '--format=%H', 'HEAD', '--', path], { cwd: root, encoding: 'utf8' }).stdout.trim()).filter(Boolean))];
            landedCredit = { message: `tactical-code: ${planSetId}/${ticketId}`, body: `Credits ${ticketId}: its changes already landed in ${shas.join(', ')}` };
          }
        } else if (landed.length && decision && !decision.ok && !input.context.handback_findings) {
          // The ticket's work is already committed; what is missing is the checklist evidence, not a commit.
          const { checklistRejection } = await import('../../.harness/src/workflow/ticket-checklist.mjs');
          const { message, instruction } = checklistRejection([decision]);
          await rejectDraft({ gate: 'ticket_checklist_check', stage: input.skill, errors: [{ code: 'TICKET_ITEMS_REMAINING', message }],
            instruction: `The code of ${ticketId} is already committed in HEAD (${landed.join(', ')}); do not rewrite it and do not send commit_request. Verify it with the ticket's tests, then report each remaining item in result.ticket_progress (ticket, item, state done, files from that list) and return completed. The runner credits the ticket to the commit that holds it. ${instruction}` });
        }
      }
      if (!credited && !landedCredit) {
        const message = `This execution is for ticket ${ticketId} of plan set ${planSetId}, and nothing is committed for that ticket: the result is completed/OK but commit_request is null.`;
        await rejectDraft({ gate: 'ticket_commit_check', stage: input.skill, errors: [{ code: 'TICKET_NOT_COMMITTED', message }],
          instruction: `${message} A result of another ticket or an earlier run does not count. Implement and verify ${ticketId} and list its changed files in commit_request, or return blocked or failed with the reason. Then submit again.` });
      }
    }
    if (input.skill === 'tactical-code' && raw.status === 'completed' && raw.code === 'OK' && planSetId) {
      // ADR-017 D1: every ticket of the assignment is either complete by checklist evidence or deferred behind a named outside blocker.
      const { checklistRejection } = await import('../../.harness/src/workflow/ticket-checklist.mjs');
      const decisions = ticketDecisions || [];
      if (decisions.some((d) => !d.ok)) {
        const { message, instruction } = checklistRejection(decisions);
        await rejectDraft({ gate: 'ticket_checklist_check', stage: input.skill, errors: [{ code: 'TICKET_ITEMS_REMAINING', message }], instruction });
      }
    }
    // The runner marks finished tickets completed. local-markdown rewrites the ticket file, which lands in the same commit; GitHub follows the commit. Advisory.
    const finishedTickets = input.skill === 'tactical-code' && planSetId && raw.status === 'completed' && raw.code === 'OK' && ticketDecisions
      ? ticketDecisions.filter((d) => d.ok && !d.deferred).map((d) => d.ticket) : [];
    const { syncTicketsCompleted } = await import('../../.harness/src/workflow/tactical-tracker-sync.mjs');
    const localSync = finishedTickets.length ? await syncTicketsCompleted({ root, planSetId, planIds: finishedTickets, local: true }) : { problems: [], paths: [] };
    const committed = await (landedCredit ? commitCredit({ root, rawPath: paths.files.raw, ...landedCredit, extraPaths: localSync.paths }) : commitStageRequest({ root, rawPath: paths.files.raw, input, extraPaths: localSync.paths })).catch((error) => {
      if (!error.omittedFiles) throw error;
      return rejectDraft({ gate: 'commit_request_completeness_check', stage: input.skill, errors: [{ code: 'UNCOMMITTED_NEW_FILES', message: error.message }],
        instruction: `${error.message} Then submit again.` });
    });
    if (committed && raw.status === 'completed' && raw.code === 'OK') {
      removeTicketReceipts(root, input.context?.plan_set_id, completedPlanIds(input, raw.result));
      if (ticketDecisions) {
        const { completeTicket } = await import('../../.harness/src/workflow/ticket-ledger.mjs');
        const { dropDeferredGap } = await import('../../.harness/src/workflow/deferred-design-gaps.mjs');
        for (const decision of ticketDecisions) if (decision.ok && !decision.deferred) { completeTicket({ root, planSetId, ticketId: decision.ticket }); dropDeferredGap(root, planSetId, decision.ticket); }
        if (finishedTickets.length) {
          const remote = await syncTicketsCompleted({ root, planSetId, planIds: finishedTickets, local: false });
          for (const problem of [...localSync.problems, ...remote.problems]) process.stderr.write(`tracker sync warning: ${JSON.stringify(problem)}\n`);
        }
      }
    }
    const resultCommand = [process.execPath, join(root, '.harness/scripts/harness-result.mjs'), '--root', root, '--worktree-ref', opts['worktree-ref'], '--execution-id', id, '--source', paths.refs.raw];
    const resultCommandRun = runStageCommand(resultCommand, { cwd: root });
    const resultCommandDirectory = `runtime/executions/${id}/result-command-attempts/${randomUUID()}`;
    let resultCommandMetadata = resultCommandRun.metadata, evidenceError;
    try { resultCommandMetadata = await saveStageCommand(root, resultCommandDirectory, resultCommandRun); }
    catch (error) { evidenceError = error.code || error.message; }
    const { exit_code: exitCode, signal, spawn_error: spawnError } = resultCommandMetadata;
    if (spawnError || exitCode !== 0) {
      if (writtenBatch) await rollbackStageDocumentWrite(root, id, { includeWritten: true });
      const childJsonError = lastJson(resultCommandRun.stderr)?.error;
      const childDetail = childJsonError || String(resultCommandRun.stderr.subarray(-1024)).trim()
        || (spawnError ? `${spawnError.name}: ${spawnError.message}` : null)
        || (signal ? `child terminated by signal ${signal}` : `child exited with status ${exitCode}`);
      const message = `Result rejected: ${childDetail}`;
      throw Object.assign(new Error(message), { explained: {
        error: message,
        code: 'RESULT_REJECTED',
        why: `The output passed the schema, but harness-result exited unsuccessfully (status ${exitCode ?? 'unknown'}${signal ? `, signal ${signal}` : ''}). ${evidenceError ? 'Writing the child evidence failed.' : `Raw child output and process metadata were preserved in ${resultCommandDirectory}.`} The workflow stage is still running.`,
        next: [...(evidenceError ? [] : [`Review ${resultCommandMetadata.process_path}, stdout.log and stderr.log before retrying.`]), `After addressing the recorded child failure, run: ${nativeCommand('finish', id)}`],
        result_command: { ...resultCommandMetadata, error: spawnError?.message || null, ...(evidenceError ? { evidence_error: evidenceError } : {}) },
      } });
    }
    let documentCommit = null;
    if (domainPlan) {
      await applyDomainSync(root, domainPlan, { commit: async (domainPaths) => (documentCommit = await commitWorkflowDocuments({ root, input, rawPath: paths.files.raw, domainPaths })) });
    } else {
      if (raw.status === 'completed' && raw.code === 'OK') await assertStageDomainSync(root, input);
      documentCommit = await commitWorkflowDocuments({ root, input, rawPath: paths.files.raw });
    }
    if (raw.status === 'completed' && raw.code === 'OK') await (await import('../../.harness/src/workflow/question-convergence.mjs')).clearQuestionRounds(root, input.context?.stage_id || input.skill);
    const envelope = await readSkillSessionJson({ root, session_directory: session, path: paths.refs.returned });
    const beforeTransition = input.skill === 'implement-wrapper' && input.context?.plan_id
      ? () => writeImplementationCheckpoint({ input, status: envelope.status, code: envelope.code, envelope, verified: true }) : null;
    try { await recordExecutionState({ root, input, binding, status: envelope.status, code: envelope.code, result_ref: envelope.result_ref, nativeTerminalAgentId: current.native_agent_id || null, beforeTransition, documentCommit }); }
    catch (error) {
      if (!error.checkpointFailure) throw error;
      await recordExecutionState({ root, input, binding, status: 'failed', code: 'EXECUTION_ERROR', reason: error.message, nativeTerminalAgentId: current.native_agent_id || null });
      throw error;
    }
    await (await import('../../.harness/src/workflow/stage-commit.mjs')).assertCommittedDocumentsCurrent(root, documentCommit);
    if (envelope.status === 'completed') await clearUntrackedBaseline(root, input);
    await (await import('../../.harness/src/workflow/question-convergence.mjs')).recordPendingQuestionRound(root, input, convergenceForCommit);
    const updated = envelope.status === 'completed' ? await readSkillSessionJson({ root, session_directory: input.context?.control_session_directory || session, path: input.context?.workflow_ref ? 'runtime/orchestrator/workflow.json' : 'runtime/orchestrator/state.json' }).catch(() => null) : null;
    if (updated) await (await import('../../.harness/src/workflow/stage-answers.mjs')).dropSettledAnswers({ root, state: updated.state || updated, stageId: errorContext.stageId, executionId: id });
    const staleOrder = updated ? staleStages(updated.state || updated) : null;
    const requirementsPresent = input.skill !== 'requirements' || Boolean(input.context?.plan_set_id && (await (await import('../../.harness/src/workflow/domain-model-gate.mjs')).planSetDocument(root, input.context.plan_set_id, 'requirements.md')).text !== null);
    await (await import('../../.harness/src/workflow/browser-environment.mjs')).releaseStageBrowserEnvironment(paths.directory);
    const requirementsRecheck = requirementsPresent && updated && input.skill === 'requirements' && envelope.status === 'completed' && envelope.code === 'OK'
      ? (await import('../../.harness/src/workflow/requirements-document-gate.mjs')).recheckRequirementsBeforeApproval({ root, state: updated.state || updated }) : null;
    const requirementsDefaults = requirementsPresent && input.skill === 'requirements' && envelope.status === 'completed' && envelope.code === 'OK'
      ? (await import('../../.harness/src/workflow/requirements-document-gate.mjs')).requirementsDefaults({ root, planSetId: input.context?.plan_set_id }) : [];
    const designApprovalNeeded = updated ? Boolean((await import('../../.harness/src/workflow/worktree-stages.mjs')).designApprovalTarget((updated.state || updated).stages, errorContext.stageId)) : true;
    const finished = compactFinished({ envelope, hookDown: hookWasDown(root, id), designApprovalNeeded, quickFix: input.skill === QUICK_FIX_STAGE && isQuickFixRequest(input.scope), stageId: errorContext.stageId, executionId: id, staleOrder, requirementsPresent, requirementsRecheck, requirementsDefaults, priorApprovalAt: updated ? priorRequirementsApproval(updated.state || updated) : null, requirementsApprovalCarried: updated ? carriedRequirementsApproval(updated.state || updated) : null, session, provider: binding.provider });
    const evidence = input.skill === 'frontend-implement' && envelope.status === 'completed' ? (await import('../../.harness/src/workflow/frontend-self-check.mjs')).frontendEvidence(envelope, { directory: input.context?.evidence_directory || join(paths.directory, 'evidence') }) : null;
    process.stdout.write(`${JSON.stringify(verbose ? { status: envelope.status, code: envelope.code, result_ref: envelope.result_ref, result: envelope.result, ...(staleOrder?.length ? { stale_stages: staleOrder } : {}) } : { ...handBack(root, finished), ...(evidence ? { evidence } : {}) })}\n`);
  }
} catch (error) { writeError(process.stderr, error, errorContext); process.exitCode = 2; }
