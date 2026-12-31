import { submitsItself } from '../providers/worker-port.mjs';
import { codexTaskName } from './harness-ids.mjs';
import { SCREEN_MOCK, pagesInTitle } from './screen-mock.mjs';
import { isCurrentRequirementsCarry } from './requirements-approval-carry.mjs';
// What the stage commands print for the orchestrator (harness-prepare-input.mjs, harness-native-stage.mjs,
// harness-context.mjs). The orchestrator's context grows with every byte these print, and a refusal it cannot act on
// sends it reading Harness source. So the default output holds only what the next step needs (ids, paths, status, the
// next command, and the payloads that must be relayed), `--verbose` prints the full detail, and every error names what
// happened, why, and the exact next command or the decision the user must make.
import { DESIGN_APPROVAL_PAIRS, legacyMergedStages, canonicalStageId, PRE_SPEC_STAGES, REQUIREMENTS_REVISION_STAGES, REQUIREMENTS_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES } from './worktree-stages.mjs';
import { cliContext, orchestratorState } from './cli-context.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { OWNER_REQUIRED_STAGES } from './stage-reopen.mjs';
import { FRONTEND_DESIGN_OWNER, frontendDesignHandoffNext } from './frontend-design-handoff.mjs';
import { summarizeReplySearch } from './approval-search.mjs';
import { runtimeAgentProvider } from './agent-config.mjs';
import { supportsRecovery, synchronousCallerIdentity } from '../providers/workflow-recovery.mjs';
import { MAX_WORKER_REPAIRS, recordedEnvelopeOfStage } from './claude-stage-dispatch.mjs';
import { GATE_ERROR_CODES, withFix } from './gate-error.mjs';
import { FORMAT_ERROR_LIMIT, FORMAT_EXPECTED_LIMIT, clipRejection, formatErrorsText } from './gate-rejection-clip.mjs';

const NATIVE = 'node .harness/scripts/harness-native-stage.mjs';
const PREPARE = 'node .harness/scripts/harness-prepare-input.mjs';
const CONTEXT = 'node .harness/scripts/harness-context.mjs';
const REPLACE_ANSWER = "To replace a stored answer or apply the user's real reply to a finished stage: node .harness/scripts/harness.mjs reply --revise-text '<the user reply verbatim>' --revise-stage <stage-id>";
const FEEDBACK_ARG = "--feedback '<actual reason or user instruction>'";
const USER_FEEDBACK_ARG = "--feedback '<user instruction verbatim>'";
const ANSWER_ARG = `--answer '[{"question_id":"<id from the question>","answer":"<user answer>"}]'`;
const NO_SOURCE = 'Do not read Harness source or state files to diagnose this; follow the next step or report this error to the user.';

export const launchCommand = (stage, extra = '') => `${NATIVE} launch --stage-id ${stage}${extra ? ` ${extra}` : ''}`;
export const nativeCommand = (action, executionId, extra = '') => `${NATIVE} ${action} --execution-id ${executionId}${extra ? ` ${extra}` : ''}`;
export const nativeReceiveCommand = (executionId, agentId) => nativeCommand('receive', executionId, `--agent-id '${agentId.replaceAll("'", "'\\''")}'`);
export const contextCommand = () => CONTEXT;

// Codex messaging and waiting rules, shared by every step that sends work back to a worker or waits for one.
export const CODEX_RESEND = 'On Codex send it with followup_task: send_message does not start a worker whose turn has ended.';
export const CODEX_WAIT = 'wait once with wait_agent timeout_ms 600000, no short polling; on timeout check list_agents; if the worker is not running, run receive without input or use followup_task instead of waiting again';
// The task_name `start` chooses for a Codex worker, so its agent id (/root/<task_name>) is known before it is spawned.
// The orchestrator binds the worker's thread id while its assignment names it /root/<task_name>. Inside the worker, its own
// thread id (CODEX_THREAD_ID) proves which agent submits, so the assigned name is accepted only when that thread is the bound one.
export function receiveAgentMatches({ bound, given, provider, stageId, executionId, threadId = process.env.CODEX_THREAD_ID }) {
  if (!bound || !given) return false;
  if (bound === given) return true;
  return provider === 'codex' && Boolean(threadId) && bound === threadId && given === `/root/${codexTaskName(stageId, executionId)}`;
}

export { codexTaskName };

// How the orchestrator starts a stage's worker. A Codex start that omits `fork_turns: "none"` (or forks the parent history)
// is denied by the Harness fresh-agent hook before anything starts, so the instruction states it in the launch result.
const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export function spawnInstruction({ agent_profile: profile, binding, assignment_path: assignment, task_name: taskName } = {}) {
  const name = profile || 'workflow_stage';
  if (binding?.provider === 'claude-code') {
    // Claude Code's Agent tool takes the model and the effort of the binding; without them the worker inherits the session's.
    const effort = CLAUDE_EFFORTS.has(binding.reasoning_effort) ? `, effort: "${binding.reasoning_effort}"` : '';
    const model = binding.model ? `, model: "${binding.model}"` : '';
    return `Start a fresh Agent with subagent_type "${name}"${model}${effort} and without the parent conversation, in the foreground (run_in_background: false); do not end your turn until it returns`;
  }
  const named = assignment && taskName;
  const args = named ? `, task_name: "${taskName}", message: ${JSON.stringify(assignment)}` : '';
  const pass = named ? `; send only that path, and tell the worker to read assignment_path whole, recovering any truncated portions in line ranges` : '';
  // The SubagentStart hook binds the worker itself, so the next step is the wait and then finish; bind is only the fallback.
  return `spawn_agent {agent_type: "${name}"${args}, fork_turns: "none"} with the binding's model and reasoning_effort${pass}. Then ${CODEX_WAIT}, then finish; run bind only if finish says the worker is unbound`;
}

export function launchAttemptDirectory(attemptId) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(attemptId || '')) throw new Error('Invalid native launch attempt ID');
  return `runtime/launch-attempts/${attemptId}`;
}

export function launchChildError({ phase, missingResult, command, preparedExecutionId, canStart, explained, evidenceError }) {
  const outcome = command.spawn_error ? `${command.spawn_error.code || command.spawn_error.name}: ${command.spawn_error.message}`
    : command.signal ? `signal ${command.signal}` : `exit status ${command.exit_code ?? 'unknown'}`;
  const message = `Native launch ${phase} ${missingResult ? 'returned no usable result' : 'failed'} (${outcome}).`;
  const inspect = preparedExecutionId && phase === 'start' && !canStart ? nativeCommand('inspect', preparedExecutionId) : CONTEXT;
  return {
    ...(explained || {
      error: message,
      code: missingResult ? 'LAUNCH_RESULT_MISSING' : 'LAUNCH_CHILD_FAILED',
      why: message,
      next: canStart ? [nativeCommand('start', preparedExecutionId)] : [inspect],
    }),
    ...(preparedExecutionId ? { prepared_execution_id: preparedExecutionId } : {}),
    launch_command: { ...command, ...(evidenceError ? { evidence_error: evidenceError } : {}) },
  };
}

// The feedback a taken-over stage resumes with. It is internal agent input, so it is English, and it holds no quote
// because the printed command wraps it in single quotes.
export const TAKEOVER_FEEDBACK = 'The previous run of this stage was interrupted when the conversation that started it ended, and it recorded no result. Continue from the committed documents and the previous input, and keep any answers already given.';
export const takeoverCommand = (stage) => launchCommand(stage, '--take-over true');

// A foreign native stage cannot be waited for or reconciled by this conversation. Provider and session identity
// together determine ownership; Claude callers need a verified current session before takeover is offered.
export function foreignRunningStage(state, identity = undefined) {
  const stage = state?.current_stage;
  const entry = stage ? state.stages?.[stage] : null;
  const caller = typeof identity === 'object' && identity !== null ? identity : synchronousCallerIdentity(identity);
  if (!supportsRecovery(caller.provider) || !caller.sessionId || !state?.orchestrator_provider || !state.orchestrator_session_id
      || (state.orchestrator_provider === caller.provider && state.orchestrator_session_id === caller.sessionId)) return null;
  if (!entry || entry.status !== 'running' || !entry.native_managed || entry.result_ref) return null;
  return { stage, entry, owner: state.orchestrator_session_id, ownerProvider: state.orchestrator_provider };
}

export const takeoverStep = ({ stage, owner }) => `${stage} is still recorded as running by another conversation (${owner}). Run node .harness/scripts/harness.mjs next to check and recover the current execution. If the user requested takeover and next instructs it, run node .harness/scripts/harness.mjs next --take-over.`;

// `--verbose` is a bare flag. A following `true` is accepted so `--verbose true` also works.
export function extractVerbose(argv) {
  const args = [];
  let verbose = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--verbose') { args.push(argv[i]); continue; }
    verbose = true;
    if (argv[i + 1] === 'true') i += 1;
  }
  return { args, verbose };
}

const clip = (value, length) => typeof value === 'string' && value.length > length ? `${value.slice(0, length)}… (${value.length - length} more characters)` : value;
const sizeOf = (value) => Buffer.byteLength(JSON.stringify(value) ?? '');

// ---- compact outputs -------------------------------------------------------------------------------------------

const oneLine = (value, length = 160) => clip(String(value ?? '').replace(/\s+/g, ' ').trim(), length);

// What the user needs to decide, small enough that the orchestrator never opens a file to show it: the title, at most two
// context lines, the reason for the recommended option, and per option its label, one-line effect and example and whether it is the recommended one. A technology option keeps
// up to three evidence lines and a visual_direction option its preview paths, because the user cannot decide without them.
export function compactQuestions(questions, { session = null } = {}) {
  return (Array.isArray(questions) ? questions : []).map((question) => {
    const context = question.context ? [question.context.why_now, ...(question.context.settled_rules || []).slice(0, 1)].filter(Boolean).map((line) => oneLine(line)).slice(0, 2) : [];
    return {
      question_id: question.question_id,
      title: question.title,
      ...(context.length ? { context } : {}),
      ...(question.decision_kind ? { kind: question.decision_kind } : {}),
      ...(question.decision_kind === SCREEN_MOCK ? { mock_pages: pagesInTitle(question.title).map((page) => (session ? join(session, page) : `.io/${page}`)) } : {}),
      ...(question.recommended_option_id && question.rationale ? { reason: oneLine(question.rationale, question.decision_kind === SCREEN_MOCK ? 600 : 160) } : {}),
      options: (question.options || []).map((option) => ({
        id: option.id,
        label: option.label,
        effect: oneLine(option.effect ?? option.consequence),
        ...(option.example ? { example: oneLine(option.example) } : {}),
        ...(option.scope_effect === 'extends' ? { scope: '[범위 확장]' } : {}),
        ...(option.id === question.recommended_option_id ? { recommended: true } : {}),
        ...(Array.isArray(option.evidence) && option.evidence.length ? { evidence: option.evidence.slice(0, 3).map((item) => oneLine(`${item.criterion}: ${item.result} (${item.source_title}, ${item.url})`)) } : {}),
        ...(Array.isArray(option.previews) && option.previews.length ? { previews: option.previews.map(({ path, viewport }) => `${viewport}: ${session && !isAbsolute(path) ? join(session, path) : path}`) } : {}),
      })),
    };
  });
}

// Commands below are written as Codex `launch` commands. A Claude Code orchestrator runs each as one Agent call instead.
// Commands below are written as the next/reply loop. A Claude Code orchestrator makes one Agent call per `spawn` it prints.
export const CLAUDE_DISPATCH_HINT = 'Run `node .harness/scripts/harness.mjs next` and follow its kind: on spawn make one Agent call with its subagent_type and prompt exactly; on ask show it in Korean and pass the user\'s reply verbatim with `node .harness/scripts/harness.mjs reply --text \'<verbatim>\' (--intent approve|recommended | --choices \'<JSON>\')`, judging the intent yourself and asking when unsure.';
export const withDispatchHint = (payload, provider = runtimeAgentProvider()) => provider === 'claude-code' && /launch --stage-id|prepare-input\.mjs --stage-id/.test(JSON.stringify(payload)) ? { ...payload, dispatch: CLAUDE_DISPATCH_HINT } : payload;

const NEXT = 'node .harness/scripts/harness.mjs next';
// The orchestrator's next step: the plain continuation is always `next`; a launch with options (feedback, reopen) keeps
// its provider form, which the runner still accepts.
export const stageCall = (provider, stage, extra = '') => !extra ? `\`${NEXT}\`` : provider === 'claude-code'
  ? `Agent(subagent_type: "workflow_stage", prompt: "harness-stage: ${stage} ${extra}")`
  : launchCommand(stage, extra);
export const answerCall = (provider, intent = null) => {
  const choices = '[{"question_id":"<id>","option_id":"<id>"}]';
  return `node .harness/scripts/harness.mjs reply --text '<the user\'s reply verbatim>'${intent ? ` --intent ${intent}` : ` --choices '${choices}'`}`;
};
// The orchestrator judges what a reply means; the runner never interprets the words.
const REPLY_INTENT_NOTE = 'Judge the meaning yourself, declare an approval only when the user meant it, always pass their words verbatim, tell the user in Korean what you processed them as, and ask when unsure.';


// prepare: the execution to start, not the stored input (that is the stage's to read, and `--verbose` prints it).
export function compactPrepared(prepared) {
  const input = prepared.input;
  if (!input?.execution_id) {
    // waiting_for_answers / waiting_for_running_stage / restart / discard results: already small, keep them and add the step.
    const { questions, answers, ...rest } = prepared;
    const waitingInstruction = prepared.clarifications?.length
      ? 'Address the user’s clarifications in chat and wait for their decisions on the outstanding questions (above).'
      : 'Ask the user the remaining questions (above) and wait for their decisions.';
    return {
      ...rest,
      ...(questions ? { questions: compactQuestions(questions) } : {}),
      ...(answers ? { answered: Array.isArray(answers) ? answers.length : Object.keys(answers).length } : {}),
      ...(prepared.waiting_for_answers ? { next: `${waitingInstruction} Then pass the user's reply verbatim: ${answerCall(runtimeAgentProvider())} (declare each choice: option_id, or text) or ${answerCall(runtimeAgentProvider(), 'recommended')} (recommended option for every open question).` } : {}),
      ...(prepared.waiting_for_running_stage ? { next: `The answer is saved. Wait for the running native subagent to end, then ${nativeCommand('finish', prepared.execution_id)}; if the stage asks again, prepare it again (no new answer needed).` } : {}),
    };
  }
  const stageId = input.context?.stage_id || input.skill;
  const transition = input.context?.transition;
  return {
    status: 'prepared',
    execution_id: input.execution_id,
    stage_id: stageId,
    ...(input.skill !== stageId ? { skill: input.skill } : {}),
    ...(transition ? { from_stage: transition.from_stage, from_code: transition.code } : {}),
    ...(input.context?.plan_id ? { plan_id: input.context.plan_id } : {}),
    ...(prepared.answer !== undefined ? { answered: true } : {}),
    next: nativeCommand('start', input.execution_id),
  };
}

// start: what spawn_agent (or Agent) needs, then the bind command. The caller passed the execution ID, the sandbox follows
// from agent_profile and the workspace is the current directory, so none of them is repeated.
export function compactStarted(started, { executionId }) {
  const { workspace, sandbox, binding, execution_id, ...rest } = started;
  const { skill, ...modelBinding } = binding || {};
  return {
    ...rest,
    binding: modelBinding,
    next: `${spawnInstruction({ ...started, binding })}. Then run finish; the SubagentStart hook binds the worker, and bind is only the fallback: ${nativeCommand('bind', executionId, '--agent-id <agent_id>')}`,
  };
}

export function launchResult({ prepared, started }) {
  const input = prepared.input;
  const executionId = input.execution_id;
  const stageId = input.context?.stage_id || input.skill;
  const transition = input.context?.transition;
  const { execution_id, next, ...full } = started;
  // assignment.md holds the guide, input, schema, output and draft paths and the agent id, so a Codex launch repeats none of them.
  const { input_path, guide, schema_path, output_path, document_draft_root, task_name, ...slim } = full;
  const rest = started.assignment_path && submitsItself(started.binding?.provider) ? slim : full;
  return {
    status: 'launched',
    execution_id: executionId,
    stage_id: stageId,
    ...(transition ? { from_stage: transition.from_stage, from_code: transition.code } : {}),
    ...(input.context?.plan_id ? { plan_id: input.context.plan_id } : {}),
    ...(prepared.answer !== undefined ? { answered: true } : {}),
    ...rest,
    next: {
      spawn: spawnInstruction(started),
      bind: nativeCommand('bind', executionId, '--agent-id <agent_id>'),
      finish: nativeCommand('finish', executionId),
      // A foreground Claude Agent has ended when the orchestrator learns its ID, so one command binds and finishes.
      ...(started.binding?.provider === 'claude-code' ? { after_agent: `${nativeCommand('bind', executionId, '--agent-id <agent_id>')} && ${nativeCommand('finish', executionId)}` } : {}),
    },
  };
}

// The result of a finished stage, without what the orchestrator never uses: the fields already at the top level, file
// hashes, the commit request the runner consumed and empty arrays.
// Questions are shown from the output itself (compactQuestions), so the orchestrator never opens the result file.
export function compactResult(result = {}, { session = null } = {}) {
  const { schema_version, execution_id, skill, status, code, summary, artifacts, questions, review_request, unplanned_additions, commit_request, commit_sha, owner_stage, dependency_gap, rule_coverage, request_items, ...extra } = result;
  const out = {};
  if (summary !== undefined) out.summary = clip(summary, 4000);
  out.artifacts = (Array.isArray(artifacts) ? artifacts : []).map(({ base, path, kind }) => ({ kind, path, ...(base && base !== 'workspace' ? { base } : {}) }));
  if (Array.isArray(questions) && questions.length) {
    out.questions = compactQuestions(questions, { session });
  }
  if (review_request) out.review_request = review_request;
  if (Array.isArray(unplanned_additions) && unplanned_additions.length) out.unplanned_additions = unplanned_additions;
  if (commit_sha) out.commit_sha = commit_sha;
  if (owner_stage) out.owner_stage = owner_stage;
  if (dependency_gap) out.dependency_gap = clip(dependency_gap, 2000);
  // The gate has checked every entry, so the count is all the caller needs.
  if (Array.isArray(rule_coverage)) out.rule_coverage_count = rule_coverage.length;
  // What the user asked for and did not get is shown whole; the rest is a count.
  if (Array.isArray(request_items)) {
    const open = request_items.filter((entry) => entry.status === 'not_done');
    out.request_items = { total: request_items.length, ...(open.length ? { not_done: open.map(({ item, reason }) => clip(`${item}: ${reason ?? ''}`, 300)), tell_user: 'Show the user these unfinished items of their request.' } : {}) };
  }
  for (const [key, value] of Object.entries(extra)) {
    const size = sizeOf(value);
    out[key] = size <= 1200 ? value : `<omitted ${size} bytes; use --verbose to print it>`;
  }
  return out;
}

// harness-context: one status read of the workflow. A finished stage is one short entry; the stage that is current or
// needs attention keeps its summary, questions and execution id.
export function compactContext(context) {
  const current = context.current_stage;
  const stages = Object.fromEntries(Object.entries(context.stages || {}).map(([id, entry]) => {
    const settled = entry.status === 'completed' && entry.code === 'OK' && id !== current && !entry.stale;
    if (settled) return [id, { status: entry.status, code: entry.code }];
    const { attempts, summary, questions, ...rest } = entry;
    const revisionEntry = REVISION_OWNERS[entry.code] && revisionAllowed(id, entry.code) && ['action_required', 'waiting'].includes(entry.status);
    const live = revisionEntry && !entry.superseded_revision && isCurrentResult(entry), staleRev = revisionEntry && !live;
    return [id, { ...rest, ...(attempts > 1 ? { attempts } : {}), ...(summary ? { summary: clip(summary, live ? REVISION_SUMMARY_WIDTH : 300) } : {}), ...(staleRev ? { stale_revision: true, next: entry.superseded_revision ? supersededRevisionStep(entry.code, id) : staleRevisionStep(entry.code, id, launchCommand(id)) } : {}), ...(live ? { ...(summary ? {} : { summary_missing: 'The stage returned no reason; show its artifacts and result_ref.' }), result_ref: entry.result_ref ?? null } : {}), ...(questions?.length ? { questions } : {}) }];
  }));
  const turn = context.orchestrator_last_turn;
  const kept = {
    ...context,
    stages,
    ...(turn ? { orchestrator_last_turn: { ...turn, message: clip(turn.message, 1500) } } : {}),
  };
  const empty = (value) => value === null || value === undefined || (Array.isArray(value) && !value.length) || (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length);
  return Object.fromEntries(Object.entries(kept).filter(([, value]) => !empty(value)));
}

const REQUIREMENTS_APPROVAL_ARGS = "--requirements-approved true --approval-answer '<the user's reply verbatim>'";
const DESIGN_APPROVAL_ARGS = "--design-approved true --approval-answer '<the user's reply verbatim>'";
const APPROVAL_REPLY_INSTRUCTION = 'Ask the user to reply naturally in this worktree’s owner conversation. Do not require `$orchestrator`, `/orchestrator`, a particular link format, or exact approval wording. Pass the user’s actual reply verbatim with the intent you inferred.';
// The guard checks the owner transcript for an actual user message after the gate; it does not require an invocation prefix.
const APPROVAL_ACCEPTED_FORMS = 'Accepted: a plain user message in the owner conversation after the gate, or an answer to an approval form that the owner conversation itself asked. The orchestrator classifies the meaning and passes the exact user wording. Not accepted: a reply from another conversation or workspace, the orchestrator\'s own words, or a bare approval flag.';
const approvalRefusalWhy = (message, base, search) => {
  const tail = search ? summarizeReplySearch(search) : message.replace(/^(?:Requirements|Publication|Design) approval answer was not recorded:?\s*/, '');
  return tail ? `${base} Refused because ${tail.charAt(0).toLowerCase()}${tail.slice(1)}${/[.!?]$/.test(tail) ? '' : '.'} The full search is in \`error\`.` : base;
};
// The nearest candidate decides what the user has to do next; the refusal never asks for a different decision.
const approvalRefusalAction = (search) => {
  const near = search?.candidates?.at(-1);
  if (near?.problems?.includes('sent_before_gate')) return 'The matching message predates the gate, so it is not approval of the current result: show the current result and ask again.';
  if (near?.problems?.includes('other_workspace')) return 'The matching message was sent while the conversation worked in another directory: ask the user to send it again from this worktree.';
  if (search?.outcome === 'not_owner_session') return `Continue in the owner conversation${search.owner ? ` (${search.owner.provider} session ${search.owner.session_id})` : ''}; this conversation's transcript is not read.`;
  if (search?.outcome === 'no_matching_message') return `Ask the user for the approval in the owner conversation${search.session_id ? ` (${search.provider} session ${search.session_id})` : ''}; none of their messages after the gate matches the reply passed.`;
  return '';
};
// The user's earlier approval of this plan set's requirements (design started then): its presence makes a new approval a diff-only one.
// The approval carried to the current requirements run because its requirements.md normalizes to the approved content.
export const carriedRequirementsApproval = (state) => { const carried = state?.requirements_approval_carried; return isCurrentRequirementsCarry(carried) && carried.to_execution === state?.stages?.requirements?.execution_id ? carried : null; };
export const priorRequirementsApproval = (state) => { const design = state?.stages?.['tactical-design']; return design?.requirements_approval ? (design.started_at ?? null) : null; };
import { revisionAllowed } from './revision-codes.mjs';
const REVISION_OWNERS = { SPEC_REVISION_REQUIRED: 'requirements', PLAN_REVISION_REQUIRED: 'to-ticket', IMPLEMENTATION_REVISION_REQUIRED: 'implement-wrapper' };
const REVISION_SUMMARY_WIDTH = 1500;
import { isCurrentResult } from './answer-text.mjs';
import { isSupersededRevision } from './worktree-stages.mjs';
const staleRevisionStep = (code, stageId, command) => `${stageId || 'The stage'}'s ${code} result is outdated because upstream stages changed after it (stale_revision). Do not treat its summary as a current conflict and do not ask the user about it. Re-run the stage with its normal launch command so it re-evaluates against the current documents: ${command}`;
const supersededRevisionStep = (code, stageId) => stageId === 'e2e-test'
  ? `e2e-test's ${code} result is outdated because the tactical-code correction it asked for completed after it (stale_revision). Do not treat its summary as a current conflict and do not ask the user about it. The final E2E runs again once the user approves the current tactical-code result: node .harness/scripts/harness.mjs next`
  : `${stageId}'s ${code} result is outdated because the design it was built on completed again after it (stale_revision). Do not treat its summary as a current conflict and do not ask the user about it. ${stageId} starts again once the user approves the current design result: node .harness/scripts/harness.mjs next`;
// A revision result is not an approval request: the user has to settle what conflicts, and the reason lives only in result.summary.
const revisionShowStep = (code, stageId) => `${stageId ? `${stageId} returned` : 'The stage returned'} ${code}, a revision the user must settle (this is not an approval request; do not ask the user to approve and do not treat a plain "yes" as a decision). First show result.summary to the user verbatim in Korean: what conflicts and in which documents. If the summary names a business decision, ask it as a question and wait for the real answer before launching the owner stage with that answer as feedback. If result.summary is empty, say that the stage returned no reason and show result.artifacts and the result path (result_ref) instead of guessing.`;
// Stages whose completion runs on to the next stage without a per-stage approval (tactical design/implementation). discover ends with the user's
// decisions; whether they become requirements now is the user's to say.
export const continuesWithoutApproval = (stageId) => TACTICAL_DESIGN_STAGES.includes(stageId) || ['interface', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data'].includes(stageId) || (REQUIREMENTS_STAGES.includes(stageId) && !['discover', 'requirements'].includes(stageId));

// What changed since the last approval, compared by the runner; the ask of `harness.mjs next` and the finish result say the same.
// A document written anew changes nearly every rule: a list nobody reads gives way to the number and the document itself.
export const CHANGES_SHOWN = 30;
export const shownChanges = (changes) => changes.length > CHANGES_SHOWN ? [`규칙 ${changes.length}개가 바뀌거나 새로 쓰였습니다. 문서를 직접 읽고 확인해 주세요.`] : changes;
export const changesStep = (changes) => changes.length > CHANGES_SHOWN
  ? `Show the changes_ko line verbatim with the link to requirements.md: ${changes.length} rules changed, too many to list. Do not run git diff or read the document for this.`
  : changes.length
  ? `Show every changes_ko line verbatim under the heading "지난 승인 뒤 바뀐 규칙" (${changes.length} rule(s) changed, removed or added since the user last approved, for a changed rule the lines that went and came) and say that every other rule stays as approved. The runner compared the documents: do not run git diff or read requirements.md for this.`
  : 'The runner compared the documents: no rule changed since the user last approved. Say so in one sentence; do not run git diff for this.';
export function finishNext({ hookDown = false, status, code, stageId, executionId, ownerStage = null, staleOrder = null, requirementsPresent = true, requirementsRecheck = null, requirementsDefaults = [], priorApprovalAt = null, requirementsApprovalCarried = null, designApprovalNeeded = true, designBlocker = null, provider = 'codex', staleResult = false, hasQuestions = false, quickFix = false }) {
  const call = (stage, extra = '') => stageCall(provider, stage, extra);
  if (quickFix && stageId === 'diagnosing-bugs' && status === 'completed' && code === 'OK') return 'Quick fix complete. Report the actual scoped verification; do not publish, push, merge, or start another stage.';
  if (stageId === 'diagnosing-bugs' && status === 'blocked' && code === 'FULL_WORKFLOW_REQUIRED') return 'The current change needs the standard workflow. Run node .harness/scripts/harness.mjs next to begin discovery without bypassing its approvals.';
  const approvalReply = `Only after the user's own approval, in any wording, pass their reply verbatim as an approval: ${answerCall(provider, 'approve')}. ${REPLY_INTENT_NOTE}`;
  if (status === 'blocked' && code === 'DEPENDENCY_INCOMPLETE' && stageId === 'frontend-visual-review' && (!ownerStage || ownerStage === 'frontend-implementation')) return `The visual review found implementation defects. Run the frontend correction for the same ticket: ${call('frontend-implementation', "--plan <ticket-id> --feedback '<visual review findings>'")}. The correction receives the persisted review result; after it completes, rerun frontend-visual-review. Do not ask the user or use --reopen-for.`;
  if (status === 'blocked' && code === 'DEPENDENCY_INCOMPLETE' && ['interface', 'tactical-ui'].includes(stageId) && (!ownerStage || ownerStage === FRONTEND_DESIGN_OWNER)) return frontendDesignHandoffNext(call);
  if (status === 'blocked' && code === 'DEPENDENCY_INCOMPLETE' && ownerStage) return `Do not ask the user about this block. Go back to the owner automatically: ${call(canonicalStageId(ownerStage), `--reopen-for ${executionId}`)}. Follow each finish instruction during revalidation, including requirements approval after bounded-context.`;
  if (status === 'completed' && code === 'OK' && stageId === 'requirements' && requirementsPresent && requirementsRecheck?.applies && !requirementsRecheck.ok) return `Do not ask for the requirements approval yet: the runner rechecked requirements.md and it no longer passes the current requirements rules (${requirementsRecheck.errors.length} error(s)). Tell the user in Korean, in one sentence: "${requirementsRecheck.notice_ko}" Then run \`node .harness/scripts/harness.mjs next\`: the runner relaunches requirements with the errors as feedback. This is not a user revision.`;
  if (status === 'completed' && code === 'OK' && stageId === 'requirements' && requirementsApprovalCarried?.to_execution === executionId) return `Continue without asking for the requirements approval: the rerun's requirements.md normalizes to the content the user approved in requirements ${requirementsApprovalCarried.from_execution} (same ids, allocation and SD classification), so the approval carries forward. ${call(staleOrder?.[0] ?? 'tactical-design')}`;
  if (status === 'completed' && code === 'OK' && stageId === 'requirements' && requirementsPresent) return `The requirements are fixed. ${priorApprovalAt ? 'Show the user the requirements.md path from artifacts and a one-sentence reason for the re-approval, in Korean. ' : 'Show the user result.summary (the approval summary) and the requirements.md path from artifacts, in Korean. '}${priorApprovalAt ? `The user already approved an earlier version of these requirements (design started ${priorApprovalAt}), so this is a re-approval of the changes only: do not show the whole document, the full rule list or the whole summary. ${requirementsDefaults.changes ? changesStep(requirementsDefaults.changes) : `Run \`git diff $(git log -1 --format=%H --until=${priorApprovalAt} -- docs/specs/<plan-set-id>/requirements.md) HEAD -- docs/specs/<plan-set-id>/requirements.md\` (the path is in artifacts) and list only the business rules (INV-*) and exceptions (EX-*) that were added, changed or removed under the heading "바뀐 규칙", one line each, saying what changed. State that every other rule stays as approved. If the diff shows no INV or EX change, say so in one sentence.`}` : `Open requirements.md once and list its business rules (INV-*) and exceptions (EX-*) in the approval request under the heading "승인할 규칙", one line each, so the user can read what they approve; do not summarise them into counts.`}${requirementsDefaults.length ? ` The runner found ${requirementsDefaults.length} decision(s) made without asking the user (defaults_ko): show every line verbatim in the approval request: lines of a decision made without asking under the heading "묻지 않고 정한 것", lines starting "에이전트가 임의로 정한 규칙" under the heading "에이전트가 임의로 정한 규칙", lines starting "이번 범위에서 뺀 것" under the heading "이번 범위에서 뺀 것"; say the user may change any of them.` : ''}${requirementsDefaults.unchanged_count ? ` ${requirementsDefaults.unchanged_count} identical decision(s) made without asking were already approved and are omitted; tell the user that and that they may still change any of them.` : ''} Ask whether to approve before tactical design. If the user's reply carries a condition or leaves a stated undecided item open, confirm it with the user before sending it as approval. ${APPROVAL_REPLY_INSTRUCTION} ${approvalReply} (it starts tactical-design with --requirements-approved true --approval-answer). For a requested change, pass the user's exact words with \`node .harness/scripts/harness.mjs reply --revise-text '<the user\'s change request verbatim>' --revise-stage requirements\`.`;
  if (status === 'completed' && code === 'OK' && designApprovalNeeded && DESIGN_APPROVAL_PAIRS.some(([source]) => source === stageId)) {
    const target = DESIGN_APPROVAL_PAIRS.find(([source]) => source === stageId)[1];
    const change = provider === 'claude-code' ? "pass their exact words with `node .harness/scripts/harness.mjs reply --revise-text '<verbatim>' --revise-stage <owning stage-id>`" : call(stageId, "--user-revision true --feedback '<the user\'s exact words>'");
    if (designBlocker) {
      const revise = provider === 'claude-code' ? `\`node .harness/scripts/harness.mjs reply --revise-text '<the user's decision verbatim>' --revise-stage ${designBlocker.owner || '<owning stage-id>'}\`` : call(designBlocker.owner || '<owning stage-id>', "--user-revision true --feedback '<the user's decision verbatim>'");
      return `Do not approve or start ${designBlocker.stage} now: it waits for a revision (${designBlocker.code}${designBlocker.owner ? `, owned by ${designBlocker.owner}` : ''}). Tell the user in Korean which document conflicts with which, show the open decision, and ask the user which document decides it. Only after the user decides, send the decision as a revision of the owning stage: ${revise}. A design approval is not sent while the target is blocked.`;
    }
    return `The complete tactical design and implementation decisions are ready. Do not start ${target} yet: it needs the user's approval of the whole design. Show result.summary and the artifact paths in Korean, including tactical-design.md and the technology, UI, API and data decisions. Summarize the decisions together and ask whether to approve. If the user's reply carries a condition or leaves a stated undecided item open, confirm it before sending it as approval. ${APPROVAL_REPLY_INSTRUCTION} ${approvalReply} (it starts ${target} with --design-approved true --approval-answer). A change request is not approval: ${change}.`;
  }
  if (status === 'completed' && code === 'OK' && (TACTICAL_DESIGN_STAGES.includes(stageId) || ['interface', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data'].includes(stageId))) {
    const sequence = [...TACTICAL_DESIGN_STAGES, ...TACTICAL_IMPLEMENTATION_STAGES];
    return `Continue without asking for stage approval: ${call(sequence[sequence.indexOf(stageId) + 1])}. Show the result summary and artifact paths in Korean.`;
  }
  // An alias of an old requirements part runs on; discover and requirements wait for the user.
  if (status === 'completed' && code === 'OK' && REQUIREMENTS_STAGES.includes(stageId) && continuesWithoutApproval(stageId)) {
    return `Continue without asking for stage approval: ${call(staleOrder?.[0] ?? REQUIREMENTS_STAGES[REQUIREMENTS_STAGES.indexOf(stageId) + 1])}. Show the result summary and artifact paths in Korean.`;
  }
  if (status === 'completed' && stageId === 'to-ticket') return `Show the user result.summary (the plan set summary) and the plan paths from artifacts, in Korean, and ask whether to publish it. ${APPROVAL_REPLY_INSTRUCTION} ${approvalReply} (the runner then publishes the plan set and records it on to-ticket).`;
  if (status === 'completed' && stageId === 'tactical-code') return `Show result.summary and all artifact paths in Korean, including the ticket outcome when available (for a ticket batch list every ticket of the batch, completed or left out; one approval covers the batch). Ask for approval and wait; do not take another ticket or run completion before approval. Route approval with ${answerCall(provider, 'approve')}, which selects the next ticket or completion step.`;
  if (status === 'completed') {
    return `Show result.summary and artifact paths in Korean, ask for approval and start no stage before it. Approve with ${answerCall(provider, 'approve')}.${staleOrder?.length ? ' It routes to the earliest stale stage first.' : ''} A change request is not approval; route it to the owning stage with the user's exact words.`;
  }
  if (code === 'USER_DECISION_REQUIRED' || code === 'REVIEW_REQUIRED' && hasQuestions) return `Show result.questions to the user in Korean (title, context lines, every option's label and effect, mark the recommended one; show an option's scope marker \`[범위 확장]\` verbatim before its label) without opening any file; wait for the reply, then pass it: ${answerCall(provider)} with one declared choice per answered question (option_id, or text for their own words), ${answerCall(provider, 'recommended')} when the user takes the recommended option for every open question. ${REPLY_INTENT_NOTE}`;
  if (code === 'REVIEW_REQUIRED') return `Run the independent review named in result.review_request, then ${call(stageId, "--feedback '<review result>'")}`;
  const revision = revisionAllowed(stageId, code) ? { SPEC_REVISION_REQUIRED: 'requirements', PLAN_REVISION_REQUIRED: 'to-ticket', IMPLEMENTATION_REVISION_REQUIRED: 'implement-wrapper' }[code] : null;
  if (revision && staleResult) return staleRevisionStep(code, stageId, call(stageId));
  if (revision) return `${revisionShowStep(code, stageId)} Then return to its owner: ${call(revision, revision === 'implement-wrapper' ? '--plan <plan-id>' : "--feedback '<the user's answer or the settled revision>'")}`.trim();
  // The running Codex process itself is broken: a relaunch inside it would fail the same way.
  if (hookDown && status === 'blocked' && code === 'ENVIRONMENT_UNAVAILABLE') return `Do not relaunch ${stageId} in this session and start no more helpers. Tell the user in Korean that Codex stopped running the Harness subagent hook (hooks.json or its trust changed after this Codex process started) and ask them to restart the Codex session. After the restart: ${call(stageId, "--feedback 'Codex session restarted'")}`;
  if (status === 'blocked' && ENVIRONMENT_BLOCK_CODES.has(code)) return `${environmentRetry(stageId, { status, code }).steps[0]} (the stage re-runs its preflight; report to the user only if it is blocked again by the same cause)`;
  if (status === 'blocked') return `Report the unblock condition in result.summary to the user; once resolved: ${call(stageId, "--feedback '<how it was resolved>'")}`;
  if (status === 'failed' || status === 'cancelled') return `Report the cause; do not rerun automatically. If the user wants to continue: ${call(stageId, FEEDBACK_ARG)}`;
  return `Resolve ${executionId} per the orchestrator skill.`;
}

export function compactFinished({ envelope, hookDown = false, stageId, executionId, staleOrder = null, requirementsPresent = true, requirementsRecheck = null, requirementsDefaults = [], priorApprovalAt = null, requirementsApprovalCarried = null, designApprovalNeeded = true, resultPath = null, session = null, provider = 'codex', quickFix = false }) {
  return {
    status: envelope.status,
    code: envelope.code,
    execution_id: executionId,
    result_ref: envelope.result_ref,
    result: compactResult(envelope.result, { session }),
    next: finishNext({ hookDown, status: envelope.status, code: envelope.code, stageId, executionId, ownerStage: envelope.result?.owner_stage || null, staleOrder, requirementsPresent, requirementsRecheck, requirementsDefaults, priorApprovalAt, requirementsApprovalCarried, designApprovalNeeded, provider, quickFix, hasQuestions: Boolean(envelope.result?.questions?.length) }),
    ...(requirementsDefaults.length && !(requirementsRecheck?.applies && !requirementsRecheck.ok) ? { defaults_ko: requirementsDefaults } : {}),
    ...(requirementsDefaults.changes?.length && !(requirementsRecheck?.applies && !requirementsRecheck.ok) ? { changes_ko: shownChanges(requirementsDefaults.changes) } : {}),
    ...(requirementsDefaults.unchanged_count && !(requirementsRecheck?.applies && !requirementsRecheck.ok) ? { defaults_unchanged_count: requirementsDefaults.unchanged_count } : {}),
  };
}

// E2E 2026-12-08 finding 4 (ADR-016 D1): a worker spawned by `harness.mjs next` hands back only this line. The questions
// stay in the recorded result, and `harness.mjs next` asks them in batches and owns the reply.
export const WORKER_HANDBACK_NEXT = 'Stage result recorded. End your turn and report only this line; the orchestrator continues with `node .harness/scripts/harness.mjs next`.';
export function workerHandBack(finished) {
  return { status: finished.status, code: finished.code, execution_id: finished.execution_id, next: WORKER_HANDBACK_NEXT };
}

// The approval gates keep a longer summary: it is what the user approves, so the orchestrator never opens the document.
const APPROVAL_GATES = new Set(['requirements', 'to-ticket', ...DESIGN_APPROVAL_PAIRS.map(([source]) => source)]);
// Other stages' worker summaries are one line of 500-600 characters; the orchestrator must see what the stage decided.
const SUMMARY_LINES = 6;
const SUMMARY_WIDTH = 1200;
const lines = (text, count, width) => String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean).slice(0, count).map((line) => clip(line, width));

// What the Claude Code orchestrator receives in place of the worker's final message (PostToolUse updatedToolOutput): the
// status and code, a short summary, artifact paths, compact questions and one `next` step. Nothing else is needed to go on.
export function stageEnvelope(finished) {
  const { result = {} } = finished;
  const approval = finished.status === 'completed' && APPROVAL_GATES.has(finished.stage_id);
  // A design stage's worker writes one long summary line and the user approves from it, so it keeps the wide clip.
  const summary = lines(result.summary, approval ? 12 : SUMMARY_LINES, approval && !TACTICAL_DESIGN_STAGES.includes(finished.stage_id) ? 400 : SUMMARY_WIDTH);
  return {
    status: finished.status,
    // ADR-016 D4: a gate code never reaches the orchestrator; the result code (OK, REVIEW_REQUIRED, ...) stays.
    ...(finished.code && !Object.hasOwn(GATE_ERROR_CODES, finished.code) ? { code: finished.code } : {}),
    stage_id: finished.stage_id,
    execution_id: finished.execution_id,
    ...(summary.length ? { summary } : {}),
    ...(result.artifacts?.length ? { artifacts: result.artifacts.map(({ path }) => path) } : {}),
    ...(result.questions?.length ? { questions: result.questions } : {}),
    ...(result.review_request ? { review_request: result.review_request } : {}),
    ...(result.commit_sha ? { commit_sha: result.commit_sha } : {}),
    ...(result.owner_stage ? { owner_stage: result.owner_stage } : {}),
    ...(result.dependency_gap ? { dependency_gap: clip(result.dependency_gap, 400) } : {}),
    ...(finished.stale_stages?.length ? { stale_stages: finished.stale_stages } : {}),
    next: finished.next,
  };
}

// format_error: the paths, rules and expectations go back to the same subagent, so each value is clipped.
export function formatErrorResult({ executionId, agentId, errors, schemaPath, outputPath, verbose }) {
  return {
    status: 'format_error',
    execution_id: executionId,
    errors: verbose ? errors : errors.slice(0, FORMAT_ERROR_LIMIT).map((item) => ({ ...item, value: clip(item.value, 300), expected: clip(item.expected, FORMAT_EXPECTED_LIMIT) })),
    ...(!verbose ? { errors_text: formatErrorsText(errors) } : {}),
    ...(!verbose && errors.length > FORMAT_ERROR_LIMIT ? { errors_omitted: errors.length - FORMAT_ERROR_LIMIT } : {}),
    schema_path: schemaPath,
    output_path: outputPath,
    receive_command: nativeReceiveCommand(executionId, agentId),
    code: 'FORMAT_ERROR',
    why: 'The stage output does not match its schema; the stage is still running and nothing was recorded.',
    next: [
      'Send errors (path, rule, expected, value), schema_path and the exact receive_command to the same subagent. Ask it to correct its JSON and submit it for this execution; never compose or move output yourself. For a read-only subagent, relay its corrected final JSON to receive_command unchanged. ' + CODEX_RESEND,
      `Then run again: ${nativeCommand('finish', executionId)}`,
      'If the same errors come back after the rewrite, report them to the user and stop.',
    ],
  };
}

// finish found no output file for a bound worker: that is a worker that has not submitted yet, not a schema error, so
// the answer says what to wait for and how its result reaches Harness. `errors` and `receive_command` keep the format_error shape.
export function outputMissingResult({ executionId, agentId, errors, schemaPath, outputPath }) {
  const receive = nativeReceiveCommand(executionId, agentId);
  return {
    status: 'output_missing',
    execution_id: executionId,
    errors,
    schema_path: schemaPath,
    output_path: outputPath,
    receive_command: receive,
    code: 'WORKER_OUTPUT_MISSING',
    why: 'The bound worker has not submitted a result for this execution, so there is nothing to record yet. This is not a schema error: the stage is still running and nothing was recorded.',
    next: [
      'If the worker is still running, wait for its completion notice instead of polling or running finish again.',
      `A worker submits by piping its one JSON object to the receive_command on standard input. If it ended without submitting, run ${receive} from the orchestrator conversation: a completed Codex worker's final JSON is read from its own transcript. In any other case pipe that final JSON unchanged: printf %s '<final JSON>' | ${receive}`,
      `Then run: ${nativeCommand('finish', executionId)}`,
    ],
  };
}

// receive had no JSON on standard input and the bound Codex worker's own transcript gives no usable final output.
const FAIL_THEN_RELAUNCH = (executionId, stageId, reason, prefix = '') => [
  `${prefix}Record the ended worker: ${nativeCommand('fail', executionId, `--reason '${reason}'`)}`,
  `Then relaunch the same stage; it keeps its earlier answers and documents: ${launchCommand(stageId || '<stage-id>', FEEDBACK_ARG)}`,
];
export function receiveRecoveryError(kind, { executionId, stageId, agentId, detail = '' }) {
  const receive = nativeReceiveCommand(executionId, agentId);
  const finish = nativeCommand('finish', executionId);
  const cases = {
    running: {
      code: 'WORKER_NOT_FINISHED',
      why: 'The bound worker has not completed its turn, so there is no final output to record. Nothing was recorded and the stage is still running.',
      next: ['Wait for the worker\'s completion notice (do not poll).', `After it ended, run ${receive} again without piping anything: Harness reads a completed Codex worker\'s final JSON from its own transcript.`],
    },
    empty: {
      code: 'NATIVE_OUTPUT_EMPTY',
      why: `The bound worker completed its turn, but its final message holds no JSON object and it wrote no output (${detail || 'empty final message'}). Nothing was recorded and the stage is still running.`,
      next: [
        `Ask the same worker to submit its result: send it ${receive} and tell it to pipe the one JSON object matching its schema to that command on standard input. ${CODEX_RESEND}`,
        `Then run: ${finish}`,
        ...FAIL_THEN_RELAUNCH(executionId, stageId, 'Native worker completed without a JSON result', 'Only if the worker cannot be reached or ends without a result again: '),
      ],
    },
    failed: {
      code: 'WORKER_FAILED',
      why: `The bound worker's turn failed (${detail || 'no reason recorded'}), so it produced no result. Nothing was recorded and the stage is still running.`,
      next: FAIL_THEN_RELAUNCH(executionId, stageId, detail.replaceAll("'", '').slice(0, 200) || 'Native worker failed'),
    },
    interrupted: {
      code: 'WORKER_INTERRUPTED',
      why: 'The bound worker\'s turn was interrupted by the host, so it produced no result. Nothing was recorded and the stage is still running.',
      next: [`Record the interruption: ${nativeCommand('recover-interrupted', executionId)}`, `Then relaunch the same stage: ${launchCommand(stageId || '<stage-id>', FEEDBACK_ARG)}`],
    },
  };
  const explained = cases[kind];
  return { error: `receive had no JSON on standard input and the bound worker's transcript gives no usable final output (${explained.code})`, ...explained };
}

export function gateErrorResult({ gate, executionId, stage, errors, instruction, additional_rejections, outputPath, feedbackPath, retryInput, relaunchStageId, rejectionCount, recovery }) {
  ({ errors, instruction, additional_rejections } = clipRejection({ errors, instruction, additional_rejections }));
  // ADR-016 D11: every error the worker receives carries { code, why, fix }.
  errors = Array.isArray(errors) ? errors.map((item) => withFix(item)) : errors;
  if (additional_rejections?.length) additional_rejections = additional_rejections.map((rejection) => (Array.isArray(rejection?.errors) ? { ...rejection, errors: rejection.errors.map((item) => withFix(item)) } : rejection));
  const fix = Array.isArray(errors) && errors.length ? errors.map((item) => item.fix).join('\n') : null;
  // Same cap as the Claude repair loop: the persisted history keeps every rejection, the envelope stops asking for another retry.
  if (rejectionCount > MAX_WORKER_REPAIRS) {
    return {
      status: 'repair_exhausted',
      code: 'GATE_ERROR',
      stage_id: stage,
      execution_id: executionId,
      error: `Gate ${gate} rejected the result ${rejectionCount} times: ${(errors || []).slice(0, 3).map((item) => typeof item === 'string' ? item : item.message || JSON.stringify(item)).join('; ').slice(0, 500)}`,
      feedback_path: feedbackPath,
      next: `The worker could not fix this in ${MAX_WORKER_REPAIRS} tries. Run node .harness/scripts/harness.mjs next: it relaunches the stage with this feedback and asks the user after its own cap. Do not edit documents, fail the execution or record completion yourself.`,
    };
  }
  // The worker has ended and the execution is recorded failed: the only next step is one relaunch carrying the gate error.
  if (relaunchStageId) {
    const reason = `${gate}: ${instruction || 'the gate rejected the finished stage'}`.replaceAll("'", "'\\''");
    return {
      status: 'gate_error',
      gate,
      execution_id: executionId,
      stage,
      errors,
      instruction,
      ...(additional_rejections?.length ? { additional_rejections } : {}),
      output_path: outputPath,
      feedback_path: feedbackPath,
      retry_input: retryInput,
      code: 'GATE_ERROR',
      ...(fix ? { fix } : {}),
      why: 'The finished stage was rejected by its gate and its worker had already ended, so the execution is recorded failed. Relaunch the stage once with the gate error as feedback.',
      next: [launchCommand(relaunchStageId, `--feedback '${reason}'`)],
    };
  }
  return {
    status: 'gate_error',
    gate,
    execution_id: executionId,
    stage,
    errors,
    instruction,
    // Other deterministic gates that failed in the same finish; each entry has gate, stage, errors and instruction.
    ...(additional_rejections?.length ? { additional_rejections } : {}),
    output_path: outputPath,
    feedback_path: feedbackPath,
    retry_input: retryInput,
    code: 'GATE_ERROR',
    fix: fix || nativeCommand('finish', executionId),
    why: 'The finished stage was rejected by its gate; nothing was committed or recorded and the stage is still running.',
    next: [
      'Use retry_input as the next input to the same subagent. It carries the persisted feedback_path and the exact gate rejection, including errors and instruction. Ask the subagent to read the feedback file and correct only the owned findings. If an error names an earlier owner_stage, the subagent must return blocked / DEPENDENCY_INCOMPLETE with result.owner_stage and result.dependency_gap pointing at that stage instead of editing its section. The orchestrator then reopens that stage itself (finish prints the command); it does not ask the user. ' + CODEX_RESEND,
      `Then run again: ${nativeCommand('finish', executionId)}`,
      'A repeated gate rejection is another correction cycle, not a reason by itself to stop or ask the user. Have the same subagent re-read the current artifact and gate findings, make every clear correction within its owned section, and resubmit; repeat until the gate passes or the subagent identifies a concrete ambiguity, missing upstream decision, or correction it cannot safely make. Only then return the appropriate USER_DECISION_REQUIRED or DEPENDENCY_INCOMPLETE result with the unresolved finding and evidence. The orchestrator must not edit the artifact or record completion on the subagent\'s behalf.',
    ],
    // A rejection with one exact recovery command names it at the top level (recovery: { code, why, fix }; `next` is
    // kept as an alias of fix); status, gate, errors, instruction and retry_input stay as above.
    ...(recovery ? { code: recovery.code, why: recovery.why, fix: recovery.fix ?? recovery.next, next: recovery.next ?? recovery.fix } : {}),
  };
}

// ---- state-aware next steps ---------------------------------------------------------------------------------------

function loadState(context) {
  try { return orchestratorState(context.root || cliContext().root); } catch { return null; }
}


// ---- blocked / DEPENDENCY_INCOMPLETE rewind -------------------------------------------------------------------------------
// A design or ticket stage blocked on upstream output is never resolved by the user or by --user-revision/--restart-requirements:
// the runner reopens the owner stage forward (--reopen-for), or, for a result without owner_stage, asks the blocked stage to name it.

const LEGACY_OWNER_FEEDBACK = "--feedback 'Re-check the blocker and return owner_stage and dependency_gap naming the earlier stage that must change.'";

function readBlockedResult(entry, root) {
  if (!entry?.result_ref) return null;
  const bases = [entry.result_session_directory, join(root, '.io')].filter(Boolean);
  for (const base of bases) {
    try { return JSON.parse(readFileSync(isAbsolute(entry.result_ref) ? entry.result_ref : join(base, entry.result_ref), 'utf8')); } catch { /* try the next base */ }
  }
  return null;
}

// The steps that handle a blocked / DEPENDENCY_INCOMPLETE `stage`, or null when it is not such a block. Never a user decision.
export function dependencyRewind(stage, entry, context = {}) {
  if (!stage || entry?.status !== 'blocked' || entry.code !== 'DEPENDENCY_INCOMPLETE' || !OWNER_REQUIRED_STAGES.includes(stage)) return null;
  let root;
  try { root = context.root || cliContext().root; } catch { root = null; }
  const named = root ? readBlockedResult(entry, root)?.owner_stage : null;
  const owner = typeof named === 'string' ? canonicalStageId(named) : named;
  if (typeof owner === 'string' && owner && entry.execution_id) {
    return { steps: [launchCommand(owner, `--reopen-for ${entry.execution_id}`)], why: `${stage} is blocked on the output of ${owner}. Go back with --reopen-for; do not ask the user and do not use --user-revision or --restart-requirements.` };
  }
  return { steps: [launchCommand(stage, LEGACY_OWNER_FEEDBACK)], why: `${stage} is blocked (DEPENDENCY_INCOMPLETE) but its result names no owner_stage (recorded by an older Harness). Relaunch it so it names the owner; do not ask the user and do not use --user-revision or --restart-requirements.` };
}

// A stage blocked by the environment (renderer, tool, tracker or network precondition) is retried by relaunching it with
// feedback: the stage runs its workspace preflight again. Other stages, --user-revision and --restart cannot unblock it.
export const ENVIRONMENT_BLOCK_CODES = new Set(['ENVIRONMENT_UNAVAILABLE']);
export function environmentRetry(stage, entry) {
  if (!stage || entry?.status !== 'blocked' || !ENVIRONMENT_BLOCK_CODES.has(entry.code) || entry.stale) return null;
  if (stage === 'e2e-test') return { steps: ['node .harness/scripts/harness.mjs next'], why: `${stage} is blocked (${entry.code}). The runner owns the final E2E retry: it asks the user retry/stop via E2E_BLOCKED and relaunches with the approved request. Do not launch e2e-test directly (it needs the runner's approved --e2e-request).` };
  return { steps: [launchCommand(stage, "--feedback '<what changed in the environment, and any user instruction given meanwhile>'")], why: `${stage} is blocked (${entry.code}). Relaunch it with --feedback: it runs its workspace preflight again. Do not start another stage, do not use --user-revision or --restart, and do not tell the user to wait. Report to the user only if the relaunch fails again with the same cause.` };
}

// Refusals the orchestrator hits while trying to go back from such a block; they point to the rewind instead of waiting.
const REWIND_REFUSAL_CODES = new Set(['STAGE_ORDER', 'PREVIOUS_RESULT_MISSING', 'PREVIOUS_UNRESOLVED', 'DEPENDENCY_INCOMPLETE', 'RESTART_REFUSED', 'USER_REVISION_REFUSED', 'REVISION_TARGET', 'REVISION_REPEATED', 'REOPEN_REFUSED', 'DISCARD_REFUSED', 'FEEDBACK_REFUSED']);

// What moves `stage`, as recorded in `entry`, forward.
export function resumeStage(stage, entry, state) {
  if (!entry) return { steps: [launchCommand(stage)] };
  // A legacy merged-duties stage is stale only in memory; see it the way the order checks do.
  if (!entry.stale && state?.stages?.[stage] === entry) entry = legacyMergedStages(state.stages)[stage] ?? entry;
  const rewind = !entry.stale && (dependencyRewind(stage, entry) || environmentRetry(stage, entry));
  if (rewind) return { steps: rewind.steps };
  const { status, code } = entry;
  if (entry.stale) return { steps: [`${launchCommand(stage)} (re-run in order; it receives the upstream change automatically: ${entry.stale.rerun_order.join(' → ')})`] };
  if (status === 'running') {
    const foreign = foreignRunningStage(state);
    if (foreign?.stage === stage) return { steps: [takeoverStep(foreign), ...(entry.execution_id ? [`If its state is unclear: ${nativeCommand('inspect', entry.execution_id)}`] : [])] };
    return { steps: [
      ...(entry.execution_id ? [`Wait for its native subagent to end (do not start another), then: ${nativeCommand('finish', entry.execution_id)}`, `If its state is unclear: ${nativeCommand('inspect', entry.execution_id)}`] : [`Wait for its native subagent to end, then run finish for its execution (${CONTEXT} shows it).`]),
    ] };
  }
  const asksUser = () => { try { const result = readBlockedResult(entry, cliContext().root); return Boolean((result?.questions ?? result?.result?.questions)?.length); } catch { return false; } };
  if (code === 'USER_DECISION_REQUIRED' || code === 'REVIEW_REQUIRED' && asksUser()) return { steps: [launchCommand(stage, ANSWER_ARG)], decision: `${stage} waits for the user's answer to its question (${CONTEXT} lists stages.${stage}.questions). Show it verbatim and wait for the real answer.` };
  if (code === 'REVIEW_REQUIRED') return { steps: [`Run the independent review ${stage} asked for, then: ${launchCommand(stage, "--feedback '<review result>'")}`] };
  const revision = revisionAllowed(stage, code) ? { SPEC_REVISION_REQUIRED: 'requirements', PLAN_REVISION_REQUIRED: 'to-ticket', IMPLEMENTATION_REVISION_REQUIRED: 'implement-wrapper' }[code] : null;
  if (!revision && status === 'waiting' && code in REVISION_OWNERS) return { steps: [`Show the user ${stage}'s unfinished result (summary in ${CONTEXT}); ${stage} may not return ${code}, so it does not go to ${REVISION_OWNERS[code]}. After the user's own reply: node .harness/scripts/harness.mjs reply --revise-text '<verbatim user reply>' --revise-stage ${stage}`] };
  if (revision) return { steps: [launchCommand(revision, revision === 'implement-wrapper' ? '--plan <plan-id>' : '')], decision: isSupersededRevision(state?.stages, stage) ? supersededRevisionStep(code, stage) : isCurrentResult(entry) ? revisionShowStep(code, stage) : staleRevisionStep(code, stage, launchCommand(stage)) };
  if (status === 'blocked') return { steps: [launchCommand(stage, "--feedback '<how the blocker was resolved>'")], decision: `${stage} is blocked (${code}). Tell the user the unblock condition from its summary (${CONTEXT}) and wait until it is resolved.` };
  if (status === 'failed' || status === 'cancelled') return { steps: [`After its native subagent has ended: ${launchCommand(stage, FEEDBACK_ARG)}`] };
  if (status === 'completed' && code === 'OK' && stage === 'tactical-code') return { steps: [`The last ticket is completed; take the next one from ready_tickets in ${CONTEXT}: ${launchCommand(stage, '--plan <ticket-id>')}`] };
  if (status === 'completed' && code === 'OK') return { steps: [`${stage} is already completed; continue with the stage after it.`] };
  return { steps: [CONTEXT] };
}

// ---- error catalogue -------------------------------------------------------------------------------------------------

const entryOf = (state, stage) => state?.stages?.[stage] ?? null;
const describe = (entry) => entry ? `${entry.status}${entry.code ? `/${entry.code}` : ''}${entry.stale ? `, stale after ${entry.stale.owner_stage} was reopened for ${entry.stale.blocked_stage}` : ''}` : 'not started';
const stageAfter = (previous) => {
  if (previous === 'workflow-compose') return PRE_SPEC_STAGES[0];
  const index = PRE_SPEC_STAGES.indexOf(previous);
  if (index >= 0) return PRE_SPEC_STAGES[index + 1] ?? TACTICAL_IMPLEMENTATION_STAGES[0];
  const flow = TACTICAL_IMPLEMENTATION_STAGES.indexOf(previous);
  return flow >= 0 ? TACTICAL_IMPLEMENTATION_STAGES[flow + 1] ?? null : null;
};
// First match wins. Every explanation returns `why` and either `next` (exact commands or steps) or `decision` (what the
// user must decide); the fallback keeps that true for errors this table does not know.
// The next step of a worker's result already recorded for this stage, or [] when there is none or it cannot be read.
function recordedNextOf(state, stage) {
  try {
    const recorded = recordedEnvelopeOfStage({ root: cliContext().root, state, stage });
    return recorded ? [recorded.next].flat().filter(Boolean) : [];
  } catch { return []; }
}

const RULES = [
  {
    re: /FIXED_INPUT_DRIFT: (\S+) already differed from HEAD .*/,
    explain: ({ m, message }) => ({ code: 'FIXED_INPUT_DRIFT', why: message, next: [
      `Inspect the leftover difference: git diff HEAD -- ${m[1]}`,
      `It predates this stage. If the committed content is correct, restore it (git checkout HEAD -- ${m[1]}); if the workspace content is wanted, return the change to requirements. Then run this stage again.`,
    ] }),
  },
  {
    re: /COMMITTED_DOCUMENT_DIVERGED: (.+) differs from commit (\w+)/,
    explain: ({ m, message }) => ({ code: 'COMMITTED_DOCUMENT_DIVERGED', why: message, next: [
      `Inspect the difference: git diff ${m[2]} -- ${m[1].replaceAll(',', '')}`,
      'Do not start the next stage until the workspace and the commit hold the same content; report this as a Harness defect.',
    ] }),
  },
  { re: /^Only tactical-code takes a ticket batch/, explain: ({ stage }) => ({ code: 'INVALID_ARGUMENT', why: 'Only the tactical-code stage accepts several tickets in one launch.', next: [`Launch ${stage || 'this stage'} with a single ticket, or launch tactical-code for the batch.`] }) },
  { re: /^Duplicate ticket in the batch/, explain: ({ stage }) => ({ code: 'INVALID_ARGUMENT', why: 'The ticket batch lists the same ticket twice.', next: [`Repeat ${launchCommand(stage || '<stage-id>')} with each ticket id once.`] }) },
  { re: /^No implementation ticket is ready/, explain: () => ({ code: 'TICKET_ORDER', why: 'Every ticket is done, blocked by a dependency or not in a startable status.', next: ['Check tracker statuses and ticket dependencies, then launch a ticket whose prerequisites are complete or report that none is ready.'] }) },
  { re: /^Quick fix requires an explicit bounded request/, explain: () => ({ code: 'INVALID_ARGUMENT', why: 'A quick fix needs an explicit bounded request and cannot bypass an active or escalated standard workflow.', next: ['Continue the active standard workflow, or restate the request as a bounded quick fix once no standard workflow is active.'] }) },
  { re: /^Failed ticket result does not match stage state/, explain: ({ context }) => ({ code: 'EXECUTION_FILE_INVALID', why: 'The failed ticket result names tickets that differ from the stage state.', next: [nativeCommand('inspect', context.executionId), 'Return this to the same worker to correct the ticket results, then finish again.'] }) },
  { re: /^Completed frontend-design-brief result does not match/, explain: ({ message }) => ({ code: 'INSTALL_OR_BINDING', why: `${message}.`, next: [], decision: 'Report this to the user: the recorded result of the screen stage and the workflow state disagree.' }) },
  { re: /^Frontend ticket \S+ cannot be part of a batch/, explain: ({ stage }) => ({ code: 'INVALID_ARGUMENT', why: 'A frontend ticket runs on its own and cannot be batched.', next: [`Launch ${stage || 'this stage'} with this frontend ticket alone.`] }) },
  { re: /^implementation tier is not configured/, explain: () => ({ code: 'PRECONDITION', why: 'The implementation tier has no model configuration.', next: ['Report that the implementation tier is not configured and ask the user to set it up.'], decision: 'Ask the user to configure the implementation tier.' }) },
  { re: /^e2e-addendum must be true/, explain: () => ({ code: 'INVALID_ARGUMENT', why: 'e2e-addendum is a flag and only accepts true.', next: ['Retry with --e2e-addendum true, or omit the option.'] }) },
  { re: /cannot start: prerequisite ticket \S+ is completed but its code lacks/, explain: ({ message }) => ({ code: 'TICKET_ORDER', why: message.replace(/;.*$/, ''), next: [`${/; (resume .*)$/.exec(message)?.[1] ?? 'Resume the prerequisite ticket with --plan <ticket-id> --feedback naming the missing code, then launch this ticket.'}`] }) },
  { re: /^Invalid canonical requirements document path/, explain: () => ({ code: 'INVALID_ARGUMENT', why: 'The canonical requirements document path is not a valid workspace-relative path.', next: ['Retry with the requirements document path the stage context names; do not invent or edit the path.'] }) },
  { re: /^Requirements draft source is missing or invalid/, explain: ({ message }) => ({ code: 'INVALID_ARGUMENT', why: `${message}. The draft the command reads is absent or unreadable.`, next: ['Return this to the same requirements worker to write the draft file, then finish again.'] }) },
  { re: /^Invalid cancellation execution id/, explain: () => ({ code: 'INVALID_ARGUMENT', why: 'The execution id given for cancellation is not a valid execution id.', next: ['Read the running execution id from the stage state, then retry the cancel command with that id.'] }) },
  { re: /^spawn-record needs this execution to be the stage\\?'s running native execution/, explain: ({ context }) => ({ code: 'NOT_RUNNING', why: 'spawn-record only records a worker for the stage\'s running native execution.', next: [nativeCommand('inspect', context.executionId), 'Run spawn-record only for the execution inspect shows as running.'] }) },
  { re: /^The worker \S+ is not verified as the direct child of this execution's conversation/, explain: ({ message, context }) => ({ code: 'WORKER_NOT_VERIFIED', why: message, next: ['As the worker: end your turn with this error.', `As the orchestrator: node .harness/scripts/harness.mjs next, or ${nativeCommand('inspect', context.executionId)}`] }) },
  { re: /^spawn-record refused: a worker is already bound to this execution/, explain: ({ context }) => ({ code: 'FRESH_AGENT_REQUIRED', why: 'This execution already has a bound worker, so a second spawn is not recorded.', next: [nativeCommand('inspect', context.executionId), 'Continue with the bound worker; start a new execution if a fresh worker is needed.'] }) },
  { re: /^spawn-record refused: the execution already has output/, explain: ({ context }) => ({ code: 'NOT_RUNNING', why: 'This execution already produced output, so a worker spawn is not recorded for it.', next: [nativeCommand('inspect', context.executionId), nativeCommand('finish', context.executionId)] }) },
  { re: /^Unsafe worker assignment file/, explain: () => ({ code: 'INVALID_ARGUMENT', why: 'The worker assignment file is a link, shared or outside the workspace.', next: ['Write the assignment to a new regular file inside the worktree, then retry with that path.'] }) },
  { re: /; pass --plan <ticket-id> to resume /, explain: ({ message, stage }) => ({ code: 'EXECUTION_FILE_INVALID', why: `${message.replace(/;.*$/, '')}. The interrupted run's input named the ticket, so the resumed run needs it again.`, next: [launchCommand(stage || '<stage-id>', "--plan <ticket-id> --feedback '<what to continue>'"), CONTEXT] }) },
  { re: /^(\S+) is empty \(0 bytes\)|^(\S+) is not valid JSON/, explain: ({ message, executionId, state, stage }) => {
    const file = /^(\S+) is /.exec(message)?.[1];
    const id = executionId || entryOf(state, stage)?.execution_id;
    return { code: 'EXECUTION_FILE_INVALID', why: `${file} cannot be read as JSON (${message.replace(/^\S+ /, '')}). A host that died mid-write leaves 0-byte execution files; they hold no result.`, next: [...(id ? [`If the stage is recorded as running by a closed conversation: ${takeoverCommand(stage || '<stage-id>')}`, `State: ${nativeCommand('inspect', id)}`] : [CONTEXT]), `Do not edit the file by hand; ${file} shows which file is affected.`] };
  } },
  { re: /^Stage feedback must be a regular unshared file$/, explain: ({ stage }) => ({ code: 'INVALID_ARGUMENT', why: 'Feedback must be stored in a regular file inside the workspace; linked or shared files are refused.', next: [`Write the feedback JSON to a new regular file inside the worktree, then retry ${launchCommand(stage || '<stage-id>')} with --feedback <workspace-relative-path>.`] }) },
  { re: /^Stage feedback must contain a JSON object$/, explain: ({ stage }) => ({ code: 'INVALID_ARGUMENT', why: 'The feedback file is not a JSON object.', next: [`Write a JSON object to a new regular file inside the worktree, then retry ${launchCommand(stage || '<stage-id>')} with --feedback <workspace-relative-path>.`] }) },
  { re: /^Requested stage binding cannot be verified: native attestation (completed_turn_metadata_missing|attestation_not_recorded|transcript_unavailable)$/, explain: ({ message, context }) => ({
    code: 'MODEL_BINDING_UNVERIFIED',
    why: `${message}. The requested model and effort require a completed turn from this execution's bound Codex worker.`,
    next: [`Once the bound worker's completed turn is recorded, repeat: ${nativeCommand('finish', context.executionId)}`, `If the metadata is still missing, inspect: ${nativeCommand('inspect', context.executionId)}`],
  }) },
  { re: /^Requested stage binding cannot be verified: native attestation (.+)$/, explain: ({ message, context }) => ({ code: 'MODEL_BINDING_UNVERIFIED', why: `${message}. The native stage has no valid file attestation for its observed model and effort.`, next: [nativeCommand('inspect', context.executionId)], decision: 'Do not accept or relaunch this result using transcript text. Report that the binding could not be verified and ask the user how to proceed.' }) },
  { re: /^Native subagent already served another execution/, explain: ({ context }) => ({ code: 'FRESH_AGENT_REQUIRED', why: 'Every new execution requires a fresh native worker in this provider session.', next: ['Spawn the assigned profile without forking or resuming a previous agent.', nativeCommand('bind', context.executionId, '--agent-id <new_agent_id>')] }) },
  { re: /was removed: stage workers write their own documents directly/, explain: ({ message }) => ({ code: 'COMMAND_REMOVED', why: message, next: ['node .harness/scripts/harness.mjs next'] }) },
  { re: /^tracker-publish has been removed/, explain: ({ message }) => ({ code: 'STAGE_RETIRED', why: message, next: [
    'Approve the completed to-ticket stage through the reply path; `node .harness/scripts/harness.mjs next` then publishes and continues.',
  ], decision: 'Do not launch tracker-publish. A legacy tracker-publish record is read as to-ticket.publication.' }) },
  { re: /^spec-me has been removed/, explain: ({ message }) => ({ code: 'WORKFLOW_RETIRED', why: message, next: [
    'For new-feature implementation, complete the requirements and tactical design flows, then continue with tactical-to-code.',
    `If an older spec-me stage is recorded without a result, and its native run and orchestrator session have ended, recover it with: ${PREPARE} --stage-id spec-me --discard-out-of-order true`,
  ], decision: 'Do not start or resume spec-me. Existing project Spec files are retained.' }) },
  { re: /^Result rejected: /, explain: ({ message, context }) => ({
    code: 'RESULT_REJECTED',
    why: `The output passed the schema, but the runner refused to record it (${message.replace(/^Result rejected: /, '')}). Nothing was committed or recorded and the stage is still running.`,
    next: [
      'Send this error to the same subagent unchanged and ask it to correct its output file (artifact paths, questions, review request); do not edit the output yourself. ' + CODEX_RESEND,
      `Then run again: ${nativeCommand('finish', context.executionId || '<execution_id>')}`,
    ],
    decision: 'If the same error returns after the rewrite, report it to the user and stop.',
  }) },
  { re: /^(\S+) cannot start before (\S+):|^(\S+) requires completed\/OK tactical design stage (\S+)/, explain: ({ m, message, state }) => {
    const stage = m[1] ?? m[3], required = m[2] ?? m[4];
    const resume = resumeStage(required, entryOf(state, required), state);
    return {
      code: 'STAGE_ORDER',
      why: `The requirements and tactical design flow runs in a fixed order, and ${required} is ${describe(entryOf(state, required))} (it must be completed/OK) before ${stage} may start. Your instruction to start ${stage} is stale; the flow decides.`,
      next: [...resume.steps, ...(/--discard-out-of-order true/.test(message) ? [`Only because ${stage} is recorded without a result (an older Harness started it out of order), once its native run has ended and its Codex session is closed: ${PREPARE} --stage-id ${stage} --discard-out-of-order true`] : [])],
      decision: resume.decision,
    };
  } },
  { re: /^Native stage is not running for this execution/, explain: ({ state, context }) => {
    const id = context.executionId;
    const found = Object.entries(state?.stages || {}).find(([, entry]) => entry?.execution_id === id)
      ?? Object.entries(state?.stages || {}).find(([, entry]) => (entry?.attempts || []).some((attempt) => attempt.execution_id === id));
    const [stage, entry] = found || [];
    if (stage && entry?.execution_id === id && entry.status !== 'running') {
      return {
        code: 'NOT_RUNNING',
        why: `Execution ${id} of ${stage} is already ${describe(entry)}; this command only applies to a running native stage, so it was probably repeated or the stage ended another way.`,
        next: [
          entry.status === 'completed' || entry.status === 'waiting' ? `Do not run it again. Its result is recorded (${describe(entry)}); continue from it per the orchestrator skill (${CONTEXT} shows the summary and questions).` : `It ended as ${describe(entry)}. If the user wants to continue: ${launchCommand(stage, FEEDBACK_ARG)}`,
        ],
      };
    }
    if (stage) {
      return { code: 'NOT_RUNNING', why: `Execution ${id} is an earlier attempt of ${stage}; a newer execution replaced it (${entry ? describe(entry) : 'unknown'}).`, next: [`Use the execution_id of the latest launch/prepare output. Current state: ${CONTEXT}`] };
    }
    return { code: 'NOT_RUNNING', why: `Execution ${id} is not the running native stage of this workflow: it was never started, was replaced, or the ID was mistyped.`, next: [`${CONTEXT} shows the current stage and its execution_id`, `To run a stage: ${launchCommand('<stage-id>')} and use the execution_id it prints`] };
  } },
  { re: /^(The execution is not the current execution of its stage|Only a cancelled native execution can be restored|The cancelled execution has no submitted output\.json|restore-submitted is run by harness\.mjs reply only)/, explain: () => ({
    code: 'RESTORE_REFUSED',
    why: 'A cancelled execution is restored only by harness.mjs reply, while it is still its stage\'s current cancelled execution and its submitted output.json exists.',
    next: [`${CONTEXT} shows the current stage and its status`, 'If the user asked to retry, pass their reply to harness.mjs reply --intent retry; do not run restore-submitted yourself'],
  }) },
  { re: /^Previous stage has no usable result(?:: (\S+) is (\w+)(?:\/(\w+))?)?/, explain: ({ m, state, stage }) => {
    const last = m[1] || state?.current_stage;
    const entry = entryOf(state, last) ?? (m[2] ? { status: m[2], code: m[3] } : null);
    const resume = last ? resumeStage(last, entry, state) : { steps: [CONTEXT] };
    return {
      code: 'PREVIOUS_RESULT_MISSING',
      why: `${stage || 'The requested stage'} continues from the workflow's current stage${last ? ` (${last}, ${describe(entry)})` : ''}, but that stage has no recorded usable result (it is running, failed, blocked or cancelled), so there is nothing to hand over. Resolve ${last || 'it'} first instead of selecting another stage.`,
      next: resume.steps,
      decision: resume.decision,
    };
  } },
  { re: /^Resolve the previous stage before selecting another(?:: (\S+) returned (\w+)\/(\w+))?/, explain: ({ m, state, stage }) => {
    const last = m[1] || state?.current_stage;
    const resume = last ? resumeStage(last, entryOf(state, last) ?? (m[2] ? { status: m[2], code: m[3] } : null), state) : { steps: [CONTEXT] };
    return { code: 'PREVIOUS_UNRESOLVED', why: `${last || 'The previous stage'} returned ${m[2] ? `${m[2]}/${m[3]}` : 'a result'} that must be handled before ${stage || 'another stage'} can start (a question to answer, a review to run, or a blocker).`, next: resume.steps, decision: resume.decision };
  } },
  { re: /^Revision must return to (\S+)/, explain: ({ m }) => ({ code: 'REVISION_TARGET', why: `The previous result asked for a revision owned by ${m[1]}, so no other stage may be prepared in between.`, next: [launchCommand(m[1], m[1] === 'implement-wrapper' ? '--plan <plan-id>' : '')] }) },
  { re: /^Question round \d+ after answers/, explain: ({ context }) => ({
    code: 'LATE_QUESTIONS',
    why: 'A second question round after answers still asks questions that do not follow from an answer (no `follows_from`). The stage is still running and the submitted result was not recorded.',
    next: [],
    decision: `Ask the user in Korean: settle the remaining late questions as agent defaults (run ${nativeCommand('finish', context.executionId || '<execution-id>', '--late-questions-as-defaults true')}) or keep asking (run ${nativeCommand('finish', context.executionId || '<execution-id>', '--allow-late-questions true')}). Run the command only after the user's reply.`,
  }) },
  { re: /^Revision repeated without changed evidence/, explain: ({ stage }) => ({
    code: 'REVISION_REPEATED',
    why: `${stage || 'The stage'} has already been reopened twice for the same revision request and returned an identical result both times; a third identical run would repeat the loop.`,
    next: [`If the user gives an instruction: ${launchCommand(stage || '<owner-stage>', `--user-revision true ${USER_FEEDBACK_ARG}`)}`],
    decision: 'Report to the user that this revision returned the same unresolved result twice (summary: ' + CONTEXT + ') and ask whether to give a new instruction, change the requirement, or stop. Do not retry without new evidence.',
  }) },
  { re: /^DESIGN_NOT_FROZEN/, explain: ({ message }) => ({ code: 'DESIGN_NOT_FROZEN', why: `${message} The design-freeze check prevents ticket authoring until the owning design stage closes each reported gap.`, next: [launchCommand(canonicalStageId('tactical-data'), "--feedback 'The design-freeze check failed; run node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <root> and close each reported gap.'"), 'node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <workspace root>'], decision: `Run ${canonicalStageId('tactical-data')} to obtain a fresh independent review; this marks downstream plans stale for revalidation. Do not author tickets until the design-freeze check passes.` }) },
  { re: /^Dependency incomplete: (\S+)/, explain: ({ m, state }) => { const resume = resumeStage(m[1], entryOf(state, m[1]), state); return { code: 'DEPENDENCY_INCOMPLETE', why: `${m[1]} must be completed before this stage; it is ${describe(entryOf(state, m[1]))}.`, next: resume.steps, decision: resume.decision }; } },
  { re: /^User revision requires feedback for/, explain: ({ stage }) => ({ code: 'USER_REVISION_REFUSED', why: `--user-revision needs --feedback with the user's instruction verbatim and a stage that can be revised (${[...REQUIREMENTS_REVISION_STAGES, 'a tactical design stage', 'to-ticket', 'implement-wrapper'].join(', ')})${stage ? `. Requested: ${stage}` : ''}.`, next: [launchCommand(stage || '<stage-id>', `--user-revision true ${USER_FEEDBACK_ARG}`)], decision: 'If the user did not give a correction, run the stage normally.' }) },
  { re: /^(수정 지시에는|--revise-stages)/, explain: ({ stage }) => ({ code: 'USER_REVISION_REFUSED', why: '여러 단계를 한 번에 수정하려면 launch --revise-stages에 {"stage","feedback"} 항목의 JSON 목록을 넘깁니다. 가장 앞 단계가 바로 다시 실행되고, 나머지 단계는 각자의 수정 지시를 가진 채 자기 차례에 실행됩니다.', next: [launchCommand(stage || '<가장 앞 stage-id>', `--revise-stages '[{"stage":"<stage-id>","feedback":"<사용자 지시 원문>"}]'`)], decision: '사용자가 지정된 단계마다 수정 내용을 주지 않았다면, 실행하기 전에 어느 단계를 고칠지 사용자에게 물어보세요.' }) },
  { re: /^Requirements revision cannot start after/, explain: ({ message }) => ({ code: 'USER_REVISION_REFUSED', why: message, decision: 'Report the published or implemented work affected by the correction to the user.' }) },
  { re: /^User revision requires the latest execution|^Stale execution input/, explain: ({ message, stage }) => ({ code: 'STAGE_ORDER', why: message, next: [CONTEXT, launchCommand(stage || '<stage-id>')] }) },
  { re: /^User revision requires a completed, failed or cancelled stage, or one waiting on its question/, explain: ({ stage, state }) => ({ code: 'USER_REVISION_REFUSED', why: `${stage || 'The stage'} is ${describe(entryOf(state, stage))}; only a completed, failed or cancelled stage, or one waiting on its question, review or its own revision, can be reopened by the user.`, next: [`To see its state: ${CONTEXT}`] }) },
  { re: /^User revision cannot start while another stage is running/, explain: ({ state }) => {
    const running = Object.entries(state?.stages || {}).find(([, entry]) => entry?.status === 'running');
    return { code: 'USER_REVISION_REFUSED', why: `${running ? `${running[0]} is still running` : 'Another stage is still running'}; a user revision cannot start until its native subagent has ended.`, next: running?.[1]?.execution_id ? [`Wait for its native subagent, then ${nativeCommand('finish', running[1].execution_id)}`, `Then repeat the same user-revision command.`] : [CONTEXT] };
  } },
  { re: /^(Implementation revision|Repair receipt|Test defect evidence|E2E repair|E2E failure|E2E request|E2E stage requires|Invalid E2E)/, explain: ({ message }) => ({ code: 'USER_REVISION_REFUSED', why: `The E2E repair or request does not satisfy its recorded evidence (${message}). These checks tie a repair to the exact failed E2E receipt and the user's approval.`, next: [...(/a final E2E decision is not answered on e2e-test/.test(message) ? ["Pass the user's answer with `node .harness/scripts/harness.mjs reply --text '<verbatim>' --choices ...`."] : []), 'Use the failure receipt, approval answer and plan exactly as the E2E result and the user\'s own words recorded them; see orchestrator references/implementation.md.'], decision: 'If the receipt or approval no longer matches (stale commit, changed profile), report it to the user and ask whether to rerun the E2E.' }) },
  { re: /^Reopen refused: /, explain: ({ message, stage }) => ({
    code: 'REOPEN_REFUSED',
    why: `A forward reopen is allowed only for the stage that the latest blocked / DEPENDENCY_INCOMPLETE result of a later stage names as owner, before the plan set was published (${message.replace(/^Reopen refused: /, '')}).`,
    next: [CONTEXT, REPLACE_ANSWER, `For a rollback the user asks for: ${PREPARE} --stage-id ${stage || '<stage-id>'} --restart-requirements true`],
    decision: 'If the blocked result names no valid owner, report it to the user and wait for their direction.',
  }) },
  { re: /^Workflow cannot complete: /, explain: ({ message }) => ({ code: 'STALE_STAGES', why: `${message}.`, next: [CONTEXT] }) },
  { re: /^Restart applies only to to-ticket|^A to-ticket restart|^Cannot restart|^Restart requires a (waiting|completed)|^This waiting to-ticket execution|^Archived restart|^Restart archive|^Multiple restart archives/, explain: ({ message }) => ({ code: 'RESTART_REFUSED', why: `A to-ticket restart is only valid for a waiting or failed to-ticket stage, before the plan set was published (${message}).`, next: [CONTEXT, REPLACE_ANSWER], decision: 'Report this refusal to the user and wait for their direction; do not edit state or retry the restart.' }) },
  { re: /^Restart target must be completed/, explain: ({ stage, state }) => ({ code: 'RESTART_REFUSED', why: `${stage || 'The stage'} is ${describe(entryOf(state, stage))}; only a completed stage can be restarted, because a restart rewinds what it already wrote.`, next: [REPLACE_ANSWER, `To run it for the first time or continue it: ${launchCommand(stage || '<stage-id>')}`, `State: ${CONTEXT}`] }) },
  { re: /^Requirements restart must be requested alone/, explain: ({ stage }) => ({ code: 'RESTART_REFUSED', why: '--restart-requirements must be the only option besides --stage-id.', next: [`${PREPARE} --stage-id ${stage || '<stage-id>'} --restart-requirements true`] }) },
  { re: /^Restart requires a clean project/, explain: () => ({ code: 'RESTART_REFUSED', why: 'A restart rewinds the plan set documents and must not overwrite project changes, so the project worktree and index must be clean.', next: ['git status --short (read only) shows what is changed'], decision: 'Ask the user to commit or stash their project changes (never discard them yourself), then repeat the same restart command.' }) },
  { re: /^Restart target must be a requirements|^Later workflow stages prevent|^Restart checkpoint commit not found|^Unrelated or later commits prevent|^Previous stage is not completed|^Invalid checkpoint path/, explain: ({ message }) => ({
    code: 'RESTART_REFUSED',
    why: /Later workflow stages/.test(message) ? 'A stage after the requirements and tactical design flow has already started, so the flow can no longer be rewound without losing that work.' : /target must be a requirements/.test(message) ? 'A requirements restart applies only to the requirements and tactical design stages.' : `The restart would rewind work it cannot prove is only this flow's (${message}).`,
    next: [CONTEXT, REPLACE_ANSWER],
    decision: 'Report this refusal to the user; a restart is not possible for this workflow state, and they decide how to proceed (for example a user revision of one stage with --user-revision).',
  }) },
  { re: /^Takeover refused: |^Taking over an interrupted stage must be requested alone/, explain: ({ message, stage, context, state }) => {
    const reason = message.replace(/^Takeover refused: /, '');
    const target = stage || '<stage-id>';
    const retry = takeoverCommand(target);
    const base = { code: 'TAKEOVER_REFUSED', why: `A stage started by another supported conversation can be taken over only when that conversation and its agent provably ended, the stage recorded no result and the project tree is clean (${reason}). Nothing was changed.` };
    if (/must be requested alone/.test(message)) return { ...base, why: `${message}. Pass only --stage-id with --take-over true.`, next: [retry] };
    if (/uncommitted changes/.test(reason)) return { ...base, next: ['git status --short (read only) lists the changes'], decision: `The interrupted stage may have left these changes. Show them to the user and ask them to commit or stash what they want to keep (never discard them yourself); then repeat: ${retry}` };
    if (/wrote its output/.test(reason)) {
      const id = /finish --execution-id (\S+)/.exec(reason)?.[1] || context.executionId || entryOf(state, stage)?.execution_id;
      return { ...base, next: [id ? nativeCommand('finish', id) : `${CONTEXT} shows its execution_id; then run finish for it`] };
    }
    if (/conversation started .+ itself/.test(reason)) return { ...base, next: [CONTEXT] };
    if (/must be the current native stage|is not recorded|another stage is running/.test(reason)) return { ...base, next: [CONTEXT], decision: 'The stage is not an interrupted run this conversation can take over; read its state and continue from it, or report the refusal to the user.' };
    if (/CODEX_THREAD_ID/.test(reason)) return { ...base, decision: 'Run the command from the Codex or Claude Code conversation that orchestrates this workflow, inside this worktree (Codex sets CODEX_THREAD_ID there). If the session id cannot be found, ask the user to continue in the conversation that started the stage.' };
    if (/Claude Code session/.test(reason)) return { ...base, decision: 'Run the command from the Claude Code session that orchestrates this workflow, inside this worktree. If its session id cannot be found, ask the user to continue in the conversation that started the stage.' };
    if (/only a stage that a Codex conversation/.test(reason)) return { ...base, decision: 'Ask the user to continue in the conversation that started this stage; its provider does not yet support verified takeover.' };
    return { ...base, next: [CONTEXT], decision: 'Report this refusal to the user and wait for their direction; do not edit state files.' };
  } },
  { re: /^Only a stage run by a Codex or Claude Code orchestrator can be verified stopped|requires the original orchestrator conversation$/, explain: ({ message, stage }) => ({
    code: 'RECOVERY_REFUSED',
    why: `This command acts only for the stage that the orchestrator conversation which started it recorded (${message}).`,
    next: [CONTEXT],
    decision: `Ask the user to continue in the conversation that started ${stage || 'this stage'}; do not run this command from another conversation.`,
  }) },
  { re: /^Running stage cannot be verified stopped/, explain: ({ message, stage, context, state }) => ({
    code: context.mode === 'takeover' ? 'TAKEOVER_REFUSED' : context.mode === 'discard' ? 'DISCARD_REFUSED' : 'RESTART_REFUSED',
    why: `The runner will not ${context.mode === 'takeover' ? 'take a stage over' : 'rewind state'} while a stage's native agent may still be running (${message.replace(/^Running stage cannot be verified stopped:? ?/, '') || 'no proof that it ended'}).`,
    next: context.mode === 'takeover'
      ? [`Wait for the ${state?.orchestrator_provider === 'claude-code' ? 'Claude Code process' : 'Codex conversation'} that started the stage to end (or let its worker end), then repeat the same command: ${takeoverCommand(stage || '<stage-id>')}`]
      : [`Wait for the native subagent to end, or close the ${state?.orchestrator_provider === 'claude-code' ? 'Claude Code process' : 'Codex session'} that started it, then repeat the same command.`, ...(/subagent started after the claim/.test(message) ? [`A subagent started after the claim was never bound: bind it with ${nativeCommand('bind', '<execution_id>', '--agent-id <agent_id>')} or inspect it with ${nativeCommand('inspect', '<execution_id>')}.`] : [])],
    decision: `If you cannot establish that it ended, ask the user to close the ${state?.orchestrator_provider === 'claude-code' ? 'Claude Code process' : 'Codex session'} and tell you.`,
  }) },
  { re: /is not out of order|must be the current native stage|^Another stage is running|^Only a stage run by a Codex orchestrator|^Discarding requires a clean|already committed documents|is not recorded in the workflow state|^No completed stage to return to|^Discarding an out-of-order stage must be requested alone/, explain: ({ message, stage }) => ({
    code: 'DISCARD_REFUSED',
    why: `--discard-out-of-order only removes a stage that an older Harness started before the flow allowed it and that has no result (${message}).`,
    next: /alone/.test(message) ? [`${PREPARE} --stage-id ${stage || '<stage-id>'} --discard-out-of-order true`] : /not out of order/.test(message) ? [`Resume it instead: ${launchCommand(stage || '<stage-id>')}`, `Or, if the user asks to redo it: ${PREPARE} --stage-id ${stage || '<stage-id>'} --restart-requirements true`] : [CONTEXT],
    decision: /clean/.test(message) ? 'Ask the user to commit or stash project changes (never discard them yourself), then repeat the command.' : /alone|not out of order/.test(message) ? undefined : 'Report this refusal to the user and wait; do not edit state files.',
  }) },
  { re: /^Feedback requires|^Feedback target|^Invalid execution feedback/, explain: ({ stage, state }) => ({
    code: 'FEEDBACK_REFUSED',
    why: `--feedback only continues a stage that failed, was cancelled, was blocked, asked for a review or a matching revision, or was interrupted; ${stage || 'this stage'} is ${describe(entryOf(state, stage))}.`,
    next: [
      `If the user wants to change a completed stage: ${launchCommand(stage || '<stage-id>', `--user-revision true ${USER_FEEDBACK_ARG}`)} (requirements revision stages, tactical design stages, to-ticket and implement-wrapper)`,
      `If it waits for the user's answer: ${launchCommand(stage || '<stage-id>', ANSWER_ARG)}`,
      `State: ${CONTEXT}`,
    ],
  }) },
  { re: /^User answer required|^Stage is not waiting|^Answers must be a JSON array|^Invalid, duplicate, or stale answer|^Answers for a running stage|^Conflicting deferred answer|^Recorded decision answers|^Duplicate question ID|^User answer must not be empty|^Pending response does not match|^Pending decision belongs|^Invalid deferred answers|^Deferred answers|^Pending answers/, explain: ({ message, stage }) => ({
    code: 'ANSWER_REFUSED',
    why: `The answer was not accepted (${message}). Answers must be a JSON array of {question_id, answer} using the question_id values of the stage's current question; once every answer of a batch is recorded it cannot be replaced.`,
    next: [`${CONTEXT} lists the stage's current questions (stages.${stage || '<stage-id>'}.questions)`, launchCommand(stage || '<stage-id>', ANSWER_ARG)],
    decision: /stale|Conflicting|differ/.test(message) ? 'Ask the user again for the answer to the current question; do not copy an earlier answer to a new question id.' : undefined,
  }) },
  { re: /scheduled an execution but printed no worker-start instruction/, explain: ({ stage }) => ({
    code: 'LAUNCH_NO_SPAWN',
    why: 'The launch scheduled an execution but printed no instruction for starting its worker, so no worker can be spawned from this output.',
    next: [launchCommand(stage || '<stage-id>')],
  }) },
  { re: /^Native subagent status is not confirmed|^Stage already running/, explain: ({ message, stage, state }) => {
    const entry = entryOf(state, stage);
    const id = /\(execution (\S+)\)/.exec(message)?.[1] || entry?.execution_id;
    const foreign = foreignRunningStage(state);
    if (foreign) {
      return {
        code: 'STAGE_RUNNING',
        why: `${foreign.stage} is recorded as running by another conversation (${foreign.owner}); this conversation did not spawn its agent, so it cannot wait for or finish it, and the runner will not start a second run of it.`,
        next: [takeoverStep(foreign), ...(foreign.entry.execution_id ? [`If you need its state first: ${nativeCommand('inspect', foreign.entry.execution_id)}`] : [])],
      };
    }
    // A worker Claude Code ran in the background may already have a recorded result: its next step leads the answer.
    const recordedNext = recordedNextOf(state, stage);
    return {
      code: 'STAGE_RUNNING',
      why: `${stage || 'The stage'} is recorded as running and its native subagent has not reported the end, so the runner will not start a second run of it.`,
      next: [...recordedNext, ...(id ? [`Wait for the subagent to end, then: ${nativeCommand('finish', id)}`, `Unsure whether it is alive: ${nativeCommand('inspect', id)}`, `Only after the host reports the agent failed or was cancelled: ${nativeCommand('fail', id, "--reason '<the actual failure>'")}`] : [CONTEXT])],
    };
  } },
  { re: /^Recovery requires the original Codex parent session/, explain: () => ({ code: 'RECOVERY_SESSION_MISMATCH', why: 'Only the original Codex parent can reconcile its bound agent. Inspect the workflow for the supported next action in this conversation.', next: [CONTEXT] }) },
  { re: /^The active independent review belongs to a different stage execution$/, explain: ({ context }) => ({
    code: 'REVIEW_EXECUTION_MISMATCH',
    why: 'The active review was admitted for another execution and does not cover this stage’s current document batch.',
    next: [
      nativeCommand('inspect', context.executionId || '<execution_id>'),
      'Record the previous review in its owning execution if its reviewer finished. If the review was interrupted, abort that attempt with the owning review command and the actual reason. Then ask the current stage worker to admit a new review.',
    ],
  }) },
  { re: /^Native stage must be bound to the actual subagent ID/, explain: ({ context }) => ({
    code: 'NOT_BOUND',
    why: 'finish and receive only act on the subagent that was bound to this execution, and none is bound yet: its worker was never started (a spawn the fresh-agent hook denied or that failed starts nothing) or its real agent id was not recorded. The stage is still running and nothing was recorded.',
    next: [
      'Spawn the fresh worker for this execution now. The launch output has its agent_profile, binding and guide; on Codex call spawn_agent with that agent_type and fork_turns: "none" (after a fresh-agent hook denial, repeat the same call with fork_turns: "none").',
      nativeCommand('bind', context.executionId || '<execution_id>', '--agent-id <agent_id>'),
      `Then wait for the worker and run: ${nativeCommand('finish', context.executionId || '<execution_id>')}`,
    ],
  }) },
  { re: /^Native subagent output is empty$/, explain: ({ context }) => {
    const id = context.executionId || '<execution_id>';
    return {
      code: 'RECEIVE_INPUT_EMPTY',
      why: 'receive records the subagent\'s final JSON from standard input and none arrived: the command ran without a pipe, and this conversation cannot read the worker\'s final output from its transcript instead. Nothing was recorded and the stage is still running.',
      next: [
        `If the worker already submitted its result itself, run: ${nativeCommand('finish', id)}`,
        `Otherwise relay the worker's final JSON unchanged on standard input: printf %s '<final JSON>' | ${nativeCommand('receive', id, "--agent-id '<agent_id>'")}`,
      ],
    };
  } },
  { re: /^Invalid verified native subagent rebind|^Native binding repair requires|^Existing native binding is valid|^Replacement native binding is not verified/, explain: ({ message, context }) => ({ code: 'BIND_REPAIR_REFUSED', why: `${message}. The runner only repairs an invalid binding when the current owner transcript uniquely proves the replacement worker and its requested completed model/effort.`, next: [`Inspect the unchanged stage: ${nativeCommand('inspect', context.executionId || '<execution_id>')}`, 'Do not edit workflow state or accept output from a different/unverified worker.'] }) },
  { re: /^--repair-binding true is only valid with bind/, explain: ({ message, context }) => ({ code: 'INVALID_ARGUMENT', why: `The command line was rejected (${message}).`, next: [`Use ${nativeCommand('bind', context.executionId || '<execution_id>', '--agent-id <verified-agent-id>', '--repair-binding true')} only for an invalid existing binding.`] }) },
  { re: /^Native subagent binding|^Native stage changed before terminal|^Invalid native subagent ID/, explain: ({ context }) => ({ code: 'BIND_MISMATCH', why: 'The agent id does not match the one bound to this running execution, or the stage changed while this command ran.', next: [`State and bound agent: ${nativeCommand('inspect', context.executionId || '<execution_id>')}`, 'Use the agent id returned by the spawn tool, never a guessed one.'] }) },
  { re: /^Execution input not found|^Invalid execution ID|^Duplicate execution inputs|^Execution input identity mismatch/, explain: ({ context }) => ({ code: 'INPUT_NOT_FOUND', why: `No prepared input exists for execution ${context.executionId || 'this ID'}: it was mistyped, copied wrongly, or never prepared in this worktree.`, next: [`Prepare and start the stage again and use the execution_id it prints: ${launchCommand('<stage-id>')}`, `Current state: ${CONTEXT}`] }) },
  { re: /change directory|does not match the current worktree|cannot select another workspace|^Workflow commands require a registered linked worktree|^Run this command from the target worktree/, explain: ({ message }) => {
    const target = /\(([^)]+)\)/.exec(message)?.[1];
    return { code: 'WRONG_WORKSPACE', why: 'Workflow commands run only inside the worktree that owns the workflow, and they find its root, plan set and worktree.json themselves.', next: [target ? `cd ${target}, then repeat the command without --root, --plan-set or --worktree-ref` : 'Repeat the command from the workflow worktree without --root, --plan-set or --worktree-ref'], decision: target ? undefined : 'If you do not know the worktree path, ask the user which workspace to continue in.' };
  } },
  { re: /^PERMISSION_REQUIRED: the Harness subagent hook/, explain: ({ message }) => ({ code: 'HOOK_NOT_TRUSTED', why: 'Codex stages need the Harness subagent hook to record native subagent identity, and it is missing or not trusted.', next: [], decision: `Ask the user to ${/missing/.test(message) ? 'run Harness setup with the codex provider' : 'open Codex, run /hooks and trust "Recording Harness subagent" for SubagentStart and SubagentStop'}, then repeat the command. Stages do not start without it.` }) },
  { re: /^Worktree preparation is incomplete|^Workflow composition record is missing|^Worktree record is not active|^Worktree reference does not match|^Worktree record must be|requires plan_set_id in worktree\.json/, explain: ({ message }) => ({ code: 'WORKFLOW_NOT_READY', why: `This directory is not an active, composed workflow worktree (${message}).`, next: [CONTEXT], decision: 'If workflow-compose never completed, start the workflow through the orchestrator skill (workflow-compose); otherwise report this error to the user.' }) },
  { re: /^tactical-code \S+ cannot start before its prerequisite|^Ticket \S+ is already completed/, explain: ({ message }) => ({ code: 'TICKET_ORDER', why: `tactical-code builds one published ticket per run, after the tickets it depends on are completed (${message}).`, next: [`${CONTEXT} lists ready_tickets with the tickets still open and their prerequisites`, launchCommand('tactical-code', '--plan <ticket-id>')], decision: 'Pick a ready ticket; do not start a ticket whose prerequisite is open, and do not mark a ticket completed yourself.' }) },
  { re: /^Ticket \S+ is not a frontend ticket|^Frontend implementation requires completed tracker publication|^Frontend ticket requires completed\/OK|^Frontend .+ belongs to a different ticket|^Frontend visual review does not cover the current implementation/, explain: ({ message }) => ({ code: 'FRONTEND_ORDER', why: message, next: [CONTEXT], decision: 'Use the same ready frontend ticket and finish publication, design, implementation and visual review in order.' }) },
  { re: /needs --plan|needs the assigned \S+ from its previous input|needs the assigned ticket or plan|--plan applies only|--plan needs|^Invalid plan ID|is not part of plan set/, explain: ({ message }) => ({ code: 'PLAN_ARGUMENT', why: `implement-wrapper builds exactly one plan and tactical-code exactly one ticket that you assign, and --plan must name a plan file of this plan set (${message}).`, next: [`${CONTEXT} lists plans, ready_tickets, plan_tickets and implementation_reviews; pick the next ready one from there`, launchCommand('tactical-code', '--plan <ticket-id>')] }) },
  { re: /^Completed to-ticket and user publication approval|^Publication approval is only valid|^publication-approved must be|^Publication approval answer was not recorded/, explain: ({ message, error }) => ({ code: 'PRECONDITION', why: approvalRefusalWhy(message, 'Publication needs a completed to-ticket and the user\'s own approval of the reviewed plan set: the reply must match a user message or form answer in the provider transcript after to-ticket finished. The orchestrator\'s words or a bare flag are not approval.', error?.approval_search), next: [], decision: `Show the whole reviewed plan set to the user and ask whether to publish it. ${APPROVAL_REPLY_INSTRUCTION} ${APPROVAL_ACCEPTED_FORMS} ${approvalRefusalAction(error?.approval_search)} Only after the user replies, pass that reply verbatim as the harness answer on the completed to-ticket stage; the runner then publishes.`.replace(/\s{2,}/g, ' '), approval_search: error?.approval_search }) },
  { re: /^Requirements recheck required before approval: requirements (\S+)/, explain: ({ m, error }) => ({ code: 'REQUIREMENTS_RECHECK', why: 'The fixed requirements.md no longer passes the current requirements rules, so the approval was not recorded and domain-model did not start. The errors are in `error`.', next: ['node .harness/scripts/harness.mjs next'], decision: `Tell the user in Korean, in one sentence: "${error?.requirements_recheck?.notice_ko ?? '요구사항 문서가 현재 검증 기준을 충족하지 못해, 승인을 묻기 전에 요구사항 작성 단계를 먼저 다시 엽니다.'}" Then run \`node .harness/scripts/harness.mjs next\`; do not ask for the approval again until the relaunched requirements finishes.` }) },
  { re: /^설계 승인이 막혀/, explain: ({ message }) => ({ code: 'DESIGN_APPROVAL_BLOCKED', why: message, next: [], decision: '열린 수정 내용을 사용자에게 한국어로 알리고 기다립니다. 막힌 단계를 실행하지 않고 승인을 다시 보내지 않습니다.' }) },
  { re: /^Design approval answer was not recorded|^Design approval is only valid|^design-approved must be/, explain: ({ message, error }) => ({ code: 'PRECONDITION', why: approvalRefusalWhy(message, 'A tactical design stage and tactical-technology start only after the user approved the previous design stage\'s current result: the reply must match a user message or form answer in the provider transcript after that stage finished. The orchestrator\'s words or a bare flag are not approval.', error?.approval_search), next: [], decision: `Show the previous design stage's summary, document path and the decisions it asks the user to check, in Korean, and ask the user whether to approve it. ${APPROVAL_REPLY_INSTRUCTION} ${APPROVAL_ACCEPTED_FORMS} ${approvalRefusalAction(error?.approval_search)} Only after the user replies, pass that reply verbatim: ${launchCommand(error?.design_stage || '<next-stage-id>', DESIGN_APPROVAL_ARGS)}`.replace(/\s{2,}/g, ' '), approval_search: error?.approval_search }) },
  { re: /^Fixed requirements document changed after requirements /, explain: ({ message }) => ({ code: 'REQUIREMENTS_DOCUMENT_CHANGED', why: message, next: [CONTEXT], decision: 'Do not ask for approval of this execution or overwrite the working document. Resolve the drift first: use the verified fixed document, or route the intended edits through a fresh requirements execution and then obtain approval.' }) },
  { re: /^Requirements approval answer was not recorded|^Requirements approval is only valid|^requirements-approved must be/, explain: ({ message, error }) => ({ code: 'PRECONDITION', why: approvalRefusalWhy(message, 'Tactical design starts only after the user approved the fixed requirements: the reply must match a user message or form answer in the provider transcript after bounded-context finished. The orchestrator\'s words or a bare flag are not approval.', error?.approval_search), next: [], decision: `Show the fixed requirements.md to the user and ask whether to approve it. ${APPROVAL_REPLY_INSTRUCTION} ${APPROVAL_ACCEPTED_FORMS} ${approvalRefusalAction(error?.approval_search)} Only after the user replies, pass that reply verbatim: ${launchCommand('domain-model', REQUIREMENTS_APPROVAL_ARGS)}`.replace(/\s{2,}/g, ' '), approval_search: error?.approval_search }) },
  { re: /^The reply for --answer-text must not be empty|^Usage: harness\.mjs reply --text|^--intent must be |^--choices needs|^--revise-stage goes/, explain: () => ({ code: 'ANSWER_REFUSED', why: 'The answer command takes the user\'s reply verbatim plus the declared choices or intent.', next: ["Pass the reply: node .harness/scripts/harness.mjs reply --text '<the user\'s reply verbatim>' with --intent approve|recommended or --choices (Claude Code: Agent prompt \"harness-stage: answer\" with the JSON choices on the first line below and the reply under it)"] }) },
  { re: /^Fixed requirements with domain IDs require a domain sync plan/, explain: ({ stage, context }) => ({ code: 'DOMAIN_SYNC_MISSING', why: 'requirements fixed requirements.md, which holds shared domain IDs, without the shared definition proposal. The stage is still running and nothing was recorded. The stage worker writes the proposal itself; the caller never runs it for the worker.', next: [`Write runtime/executions/${context.executionId || '<execution_id>'}/domain-sync-proposal.json ({"schema_version":1,"links":{},"changes":[]} when no shared definition changes; otherwise the links and changes of GUIDE step 9). Optionally preview the plan with HARNESS_STAGE_EXECUTION_ID=${context.executionId || '<execution_id>'} node .harness/scripts/harness-domain.mjs sync plan <plan-set-id> <workspace-relative proposal path>; finish computes and stores the plan from the proposal.`, 'Then submit the same result JSON again.'], decision: 'If the worker cannot write the proposal after a repeat, report the error to the user and stop; do not write it yourself.' }) },
  { re: /^Completed (\S+) result is required for implementation/, explain: ({ m }) => ({ code: 'PRECONDITION', why: `Implementation builds on the recorded result of ${m[1]}, which is not completed.`, next: [launchCommand(m[1])] }) },
  { re: /^sync-contracts starts only|^Plan PR requires|^Integration PR requires|^Pull request authoring requires/, explain: ({ message }) => ({ code: 'PRECONDITION', why: `${message}. These stages only start after the stages they summarize are done.`, next: [CONTEXT], decision: 'Finish the missing earlier stage first (state shows which); if the tracker mode is not GitHub, skip the PR stages.' }) },
  { re: /^Spec review|^Plan review requires|^Review admission/, explain: ({ message }) => ({ code: 'PRECONDITION', why: `${message}. A review is tied to an admitted snapshot.`, next: [CONTEXT], decision: 'Follow the existing Spec or plan review admission for the admission step; do not invent it.' }) },
  { re: /runs in the main session|must select a (registered )?sub-agent skill|^Invalid argument|^Usage:|^Invalid native stage arguments|^Native agent ID is required|[Ff]ailure reason|^restart must be true|^user-revision must be true|^Absolute root|^Valid execution-id|^Absolute .*required/, explain: ({ message }) => ({ code: 'INVALID_ARGUMENT', why: `The command line was rejected (${message}).`, next: [`Prepare and start a sub-agent stage in one step: ${launchCommand('<stage-id>')}`, `Then: ${nativeCommand('bind', '<execution_id>', '--agent-id <agent_id>')} and ${nativeCommand('finish', '<execution_id>')}; fail/cancel also take --reason '<text>'`] }) },
  { re: /^Command failed: git |^Index already holds files|^Commit request/, explain: () => ({ code: 'COMMIT_BLOCKED', why: 'The runner commits a finished stage\'s documents itself and Git refused (a dirty index, changes outside the stage\'s files, or a hook). The orchestrator must not run git add or commit for the stage.', next: ['git status --short (read only) to see what is staged or modified'], decision: 'Report the Git problem to the user; the stage stays running until the cause is fixed, then repeat the same finish command.' }) },
  { re: /^Requested stage binding mismatch/, explain: ({ message, context }) => ({ code: 'MODEL_BINDING_MISMATCH', why: message, next: [nativeCommand('inspect', context.executionId)], decision: 'Report the model or effort mismatch to the user. Do not accept this stage result or silently substitute another model.' }) },
  { re: /^Skill instruction is missing|^Execution provider must match|^Invalid native stage workspace or input|^Workflow stage is ambiguous|^Missing configured low_performance model/, explain: ({ message }) => ({ code: 'INSTALL_OR_BINDING', why: `The stage cannot start with this installation or provider binding (${message}).`, next: [], decision: 'Report this to the user: the Harness installation is incomplete or was run by a different provider than the one that composed the workflow. Run Harness maintenance (update/doctor) from the orchestrator skill; do not edit files.' }) },
  // Stage document runner recovery: each names the exact command; none waits for the user.
  { re: /^Stage documents changed after their writer batch|^Review drafts changed after|^Composed stage document changed after|^Written stage document changed before finish|^Stage document changed after handoff/, explain: ({ message, context }) => ({ code: 'STAGE_DOCUMENTS_CHANGED', why: `${message}. The drafts changed while the batch was being applied, so finish must run again.`, next: [nativeCommand('finish', context.executionId || '<execution_id>'), `State: ${nativeCommand('inspect', context.executionId || '<execution_id>')}`] }) },
  { re: /^Concurrent document batches disagree|^The stage document batch is being published/, explain: ({ message, context }) => ({ code: 'STAGE_DOCUMENT_BATCH_BUSY', why: `${message}. Another command is handling the same batch.`, next: [`Wait for the other command, then repeat the same command; state: ${nativeCommand('inspect', context.executionId || '<execution_id>')}`] }) },
  { re: /^No pending stage document writer batch|^Invalid authored stage document batch|^Stage document composition does not match its assignment|^Stage document receipt does not match|^Review writer plan set does not match|^Claude writer tool admission does not match|^Unowned stage document target|^Corrupt stage document draft|^Unexpected contract seal document|^Empty contract seal document|^The stage document writer did not compose/, explain: ({ message, context }) => ({ code: 'STAGE_DOCUMENT_BATCH_INVALID', why: `${message}. The document batch cannot be used; the stage must be run again.`, next: [nativeCommand('fail', context.executionId || '<execution_id>', `--reason '${message.replace(/'/g, '')}'`), `Then relaunch: ${launchCommand(context.stageId || '<stage-id>')}`] }) },
  { re: /^Invalid document draft execution ID|^Invalid native launch attempt ID/, explain: ({ message }) => ({ code: 'INVALID_ARGUMENT', why: `${message}. Use the execution id the runner printed.`, next: [CONTEXT] }) },
  { re: /^Native output exceeds size limit|^Native output must be a regular unshared file/, explain: ({ message, context }) => ({ code: 'NATIVE_OUTPUT_INVALID', why: `${message}. The worker's output file cannot be read safely.`, next: [nativeCommand('fail', context.executionId || '<execution_id>', "--reason 'invalid native output'"), `Then relaunch: ${launchCommand(context.stageId || '<stage-id>')}`] }) },
  { re: /^The document workspace HEAD changed after publication|^Cannot restore interrupted stage document/, explain: ({ message }) => ({ code: 'DOCUMENT_RESTORE_CONFLICT', why: `${message}. Restoring would overwrite another change.`, next: ['git status --short (read only)'], decision: 'Report the conflicting document change to the user and ask whether to keep it; do not overwrite it.' }) },
  { re: /^Unsafe native observation log|^Unsafe native binding repair log|^Native agent status/, explain: ({ message }) => ({ code: 'ENVIRONMENT_UNSAFE', why: `${message}. The host's native files cannot be trusted.`, next: [], decision: 'Report the unsafe host file to the user; do not delete or edit it.' }) },
];

const FALLBACK = (message, context) => ({
  code: 'UNCLASSIFIED_HARNESS_ERROR',
  why: `Harness refused or failed this command and has no specific recovery step for it: ${message}`,
  next: [...(context.executionId ? [nativeCommand('inspect', context.executionId)] : []), `${CONTEXT} shows the workflow state`, NO_SOURCE],
  decision: 'This error has no classified recovery. If the state does not explain it, report this error to the user as written and wait for their direction.',
});

// One JSON object: `error` (what happened), `code`, `why`, and `next` (exact commands or steps) and/or `user_decision`.
export function explainError(error, context = {}) {
  const message = String(error?.message ?? error);
  const state = loadState(context);
  const stage = context.stageId;
  let explained = null;
  for (const rule of RULES) {
    const m = rule.re.exec(message);
    if (m) { explained = rule.explain({ m, message, state, stage, context, error }); break; }
  }
    // A refused worker submission names the worker's own fix; it is never a user decision.
  if (!explained && error?.submission) explained = { code: error.submission.code, why: `${message}. The worker's submission was refused.`, next: ['Return this to the same worker to fix its drafts, then finish again.'] };
  explained ??= FALLBACK(message, context);
  const current = state?.current_stage;
  const currentEntry = state?.stages?.[current];
  const rewind = REWIND_REFUSAL_CODES.has(explained.code) ? dependencyRewind(current, currentEntry, context) || environmentRetry(current, currentEntry) : null;
  if (rewind) explained = { ...explained, why: `${rewind.why} (${explained.why})`, next: rewind.steps, decision: undefined };
  const next = (explained.next || []).filter(Boolean);
  const decision = explained.decision;
  // A refusal always leaves the orchestrator a step: if no command applies it is the user's decision or a report.
  return withDispatchHint({
    error: message,
    code: explained.code,
    why: explained.why,
    ...(next.length ? { next } : {}),
    ...(decision || !next.length ? { user_decision: decision || `Report this to the user and wait for their direction. ${NO_SOURCE}` } : {}),
    ...(explained.approval_search ? { approval_search: explained.approval_search } : {}),
    ...(context.preparedExecutionId ? { prepared_execution_id: context.preparedExecutionId } : {}),
  }, context.provider || runtimeAgentProvider() || state?.orchestrator_provider || undefined);
}

export function writeError(stream, error, context = {}) {
  // An error that already carries the explanation (re-thrown from a child command) is passed through unchanged.
  const payload = error?.explained ?? explainError(error, context);
  stream.write(`${JSON.stringify(payload)}\n`);
}

export { stageAfter };
