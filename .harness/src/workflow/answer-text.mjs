import { revisionAllowed } from './revision-codes.mjs';
// Turns what the orchestrator declares a user reply to mean (per-question choices, approve, recommended, or the stage to
// revise) into launch arguments. `answer --text` and `launch --answer-text` call this. The runner never interprets the
// words: it checks only that a matching gate or open question exists and the declared ids are valid; approval quotes are
// checked downstream against the user's real messages.
import { designApprovalSource, designTargetBlocker, isCurrentResult, isCurrentStageResult, isSupersededRevision, pendingDesignApproval, PRE_SPEC_STAGES, REQUIREMENTS_REVISION_STAGES, REWIND_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_REVISION_STAGES, TACTICAL_IMPLEMENTATION_STAGES, canonicalStageId } from './worktree-stages.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { lastTicketApproved } from './last-ticket-completion.mjs';
import { nextReadyTicketForRunner } from './tickets-json.mjs';
import { frontendTicketRoute, readyFrontendTickets } from './frontend-ticket-route.mjs';
import { planOfExecution } from './deferred-design-gaps.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { publicationApproved, publicationDone } from './runner-publication.mjs';
import { parseRevisionDirectives } from './stage-reopen.mjs';
import { answerConflictMessage } from './questions.mjs';
import { recheckRequirementsBeforeApproval, requirementsRecheckFeedback } from './requirements-document-gate.mjs';

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

export function readWorkflowState(root) {
  const base = join(root, '.io/runtime/orchestrator');
  const workflow = readJson(join(base, 'workflow.json'));
  return workflow?.state || workflow || readJson(join(base, 'state.json'));
}

export const REPLY_INTENTS = ['approve', 'recommended'];
const optionAnswer = (option, rest = '') => `${option.label} (${option.id})${rest ? `: ${rest}` : ''}`;
const optionsOf = (question) => question.options || [];
const listOpen = (questions) => questions.map((question) => `${question.question_id} "${question.title}" (options: ${optionsOf(question).map((option) => option.id).join(', ') || 'none, free text'})`).join(' | ');
const filled = (value) => typeof value === 'string' && value.trim() !== '';

// `choices` is the orchestrator's declaration: [{question_id, option_id?, text?}], with an option id, free text, or both.
// `recommended` declares the recommended option for every open question. -> { answers } | { clarification }
export function declaredAnswers(questions, { choices = null, recommended = false, answered = [], stored = [], words = '' } = {}) {
  const open = questions.filter((question) => !answered.includes(question.question_id));
  if (!open.length) return { clarification: 'Every question already has an answer.' };
  const refused = (why) => ({ clarification: `${why} Open questions: ${listOpen(open)}.` });
  let answers;
  if (recommended) {
    const picks = open.map((question) => [question, optionsOf(question).find((option) => option.id === question.recommended_option_id)]);
    if (picks.some(([, option]) => !option)) return refused('Not every open question has a recommended option; declare a choice for each.');
    answers = picks.map(([question, option]) => ({ question_id: question.question_id, answer: optionAnswer(option) }));
  } else {
    if (choices === null) return refused("Declare which question each choice answers: JSON [{\"question_id\":\"…\",\"option_id\":\"…\"}] (or \"text\" for the user's own words).");
    let list = choices;
    if (typeof choices === 'string') { try { list = JSON.parse(choices); } catch { return refused('The choices are not valid JSON.'); } }
    if (!Array.isArray(list) || !list.length) return refused('The choices must be a non-empty JSON array.');
    answers = [];
    for (const choice of list) {
      const question = open.find((item) => item.question_id === choice?.question_id);
      if (!question || answers.some((item) => item.question_id === choice.question_id)) return refused(`${JSON.stringify(choice?.question_id ?? null)} is not an open question or is declared twice.`);
      const hasOption = choice.option_id !== undefined, hasText = filled(choice.text);
      const option = hasOption ? optionsOf(question).find((item) => item.id === choice.option_id) : null;
      if (hasOption && !option) return refused(`${JSON.stringify(choice.option_id)} is not an option of ${question.question_id}.`);
      if (!option && !hasText) return refused(`${question.question_id} needs an option_id or a text.`);
      // "Something must change" without the change leaves the worker to guess it.
      if (option?.id === 'revise' && !hasText) return refused(`${question.question_id}: option revise needs text with the user's own words for this question; the worker sees nothing else of the reply. When the user has not said what to change, ask them.`);
      // Accepting a screen mock starts the build, so the orchestrator says which it is instead of leaving it to the words.
      if (!option && question.decision_kind === 'screen_mock') return refused(`${question.question_id} shows the user a screen mock: declare option_id revise when they want any change, or the option they accepted, and keep their words in text.`);
      answers.push({ question_id: question.question_id, answer: option ? optionAnswer(option, hasText ? choice.text.trim() : '') : choice.text.trim() });
    }
  }
  // The reply to one question is all about that question: what the user said beside the option reaches the worker too.
  const said = String(words ?? '').replace(/^\s*[$/]orchestrator\b/, '').trim(), picked = questions.length === 1 && answers.length === 1 && optionsOf(open[0]).find((option) => answers[0].answer === optionAnswer(option));
  if (picked && said && ![picked.label, picked.id, optionAnswer(picked)].includes(said)) answers = [{ ...answers[0], answer: optionAnswer(picked, said) }];
  const conflict = answerConflictMessage(questions, [...stored.filter((item) => !answers.some((next) => next.question_id === item.question_id)), ...answers]);
  return conflict ? { clarification: conflict } : { answers };
}

// The questions the workflow is waiting on (current stage unless the caller names one), with the answers already stored.
export function waitingQuestions(root, state, stageId = null) {
  const id = stageId || state?.current_stage;
  const entry = state?.stages?.[id];
  if (!entry || isSupersededRevision(state.stages, id) || entry.status !== 'waiting' || !['USER_DECISION_REQUIRED', 'REVIEW_REQUIRED'].includes(entry.code) || !entry.result_ref) return null;
  const path = isAbsolute(entry.result_ref) ? entry.result_ref : join(entry.result_session_directory || join(root, '.io'), entry.result_ref);
  const result = readJson(path);
  const questions = Array.isArray(result?.questions) ? result.questions : result?.result?.questions;
  if (!Array.isArray(questions) || !questions.length) return null;
  const pending = join(entry.result_session_directory || join(root, '.io'), `runtime/executions/${entry.execution_id}/pending-answers.json`);
  const stored = existsSync(pending) ? readJson(pending) : [];
  const storedAnswers = (Array.isArray(stored) ? stored : []).filter((item) => typeof item?.answer === 'string');
  return { stageId: id, entry, questions, answered: storedAnswers.map((item) => item.question_id), storedAnswers };
}

// What the orchestrator declared the reply to be: choices for a waiting question batch, `recommended`, or `approve` for
// the requirements, publication or design gate. Returns the launch arguments the existing commands already accept.
export function resolveReplyTarget(root, text, { intent = null, choices = null } = {}) {
  const state = readWorkflowState(root);
  if (!state?.stages) return { error: '이 worktree에서 workflow 상태를 찾지 못했습니다.' };
  const waiting = waitingQuestions(root, state) || Object.keys(state.stages).map((id) => waitingQuestions(root, state, id)).find(Boolean);
  if (!waiting && (intent === 'recommended' || choices !== null)) return { error: 'No stage is waiting for an answer to a question. Run harness-context.mjs for the current state.' };
  if (intent === 'approve' && waiting) return { error: `${waiting.stageId} is waiting for answers to its questions, not for an approval. Declare choices or recommended, or ask the user.` };
  if (waiting) {
    const mapped = declaredAnswers(waiting.questions, { choices, recommended: intent === 'recommended', answered: waiting.answered, stored: waiting.storedAnswers, words: text });
    if (mapped.clarification) return { stageId: waiting.stageId, clarification: mapped.clarification };
    return { stageId: waiting.stageId, since: waiting.entry.finished_at || waiting.entry.started_at, executionId: waiting.entry.execution_id, args: ['--stage-id', waiting.stageId, '--answer', JSON.stringify(mapped.answers)] };
  }
  if (intent === 'approve') return resolveApproval(state, text, { root });
  return { clarification: `No question is waiting and no intent was declared. Declare approve for an approval, or revise <stage-id> for a change request. Stages that can be revised: ${revisableStages(state).join(', ') || 'none yet'}.` };
}

export { isCurrentResult };
export function resolveApproval(state, text, { root = null } = {}) {
  const stages = state.stages;
  const done = (id) => stages[id]?.status === 'completed' && stages[id].code === 'OK' && !stages[id].stale;
  // A result an upstream rewind marked stale is waiting to run again, so its earlier start does not use up the approval.
  const started = (id) => Boolean(stages[id]?.execution_id) && !stages[id].stale && !(stages[id].status === 'failed' || stages[id].status === 'cancelled');
  const quoted = String(text).trim();
  // A stage that returned a revision code waits for the user to settle a conflict, not for an approval of its result.
  // A stale mark older than the stage's latest result does not make that result stale; a result older than its mark will be re-run.
  const pendingId = Object.keys(stages).find((id) => ['action_required', 'waiting'].includes(stages[id]?.status) && /_REVISION_REQUIRED$/.test(stages[id].code || '') && revisionAllowed(id, stages[id].code) && isCurrentStageResult(stages, id));
  const pending = pendingId && stages[pendingId];
  if (pending) return { error: `${pendingId} 단계가 ${pending.code}로 수정을 기다리는 중이라 승인 요청이 아닙니다. 이 답변을 승인으로 처리하지 않았고 아무것도 시작하지 않았습니다. 먼저 그 단계의 result.summary(harness-context.mjs의 stages.${pendingId}.summary, 전체는 ${pending.result_ref || 'result_ref'})를 사용자에게 보여 주고, 무엇이 충돌하는지 사용자가 직접 정한 답을 받은 뒤 소유 단계를 다시 시작하세요.` };
  // The discussion ran again: an older requirements result is not what the user approves now.
  if (state.current_stage === 'discover' && done('discover')) return { stageId: 'requirements', args: ['--stage-id', 'requirements'], approval: 'stage' };
  if (done('requirements') && !started('tactical-design')) {
    // An approval of requirements that today's rules would refuse is never recorded: it reopens requirements-fix instead.
    const recheck = root ? recheckRequirementsBeforeApproval({ root, state }) : null;
    if (recheck?.applies && !recheck.ok) return { stageId: recheck.owner_stage, args: ['--stage-id', recheck.owner_stage, '--feedback', requirementsRecheckFeedback(recheck)], reopen: 'requirements', notice: recheck.notice_ko, errors: recheck.errors };
    return { stageId: 'tactical-design', args: ['--stage-id', 'tactical-design', '--requirements-approved', 'true', '--approval-answer', quoted], approval: 'requirements' };
  }
  // ADR-016 D3c: publication is a runner step of to-ticket; the approval is recorded and `next` publishes.
  if (done('to-ticket') && !publicationDone(stages) && !publicationApproved(stages)) return { stageId: 'to-ticket', publication: true, since: stages['to-ticket'].finished_at ?? '1970-01-01T00:00:00.000Z', executionId: stages['to-ticket'].execution_id, approval: 'publication' };
  const design = pendingDesignApproval(stages);
  if (design) {
    const blocker = designTargetBlocker(stages, designApprovalSource(design));
    if (blocker) return { error: `설계 승인이 막혀 있습니다: ${blocker.stage}가 수정을 기다리는 중입니다(${blocker.code}${blocker.owner ? `, 소유 단계 ${blocker.owner}` : ''}). 아무것도 시작하지 않았고, 이 승인으로 시작하지도 않습니다.` };
    return { stageId: design, args: ['--stage-id', design, '--design-approved', 'true', '--approval-answer', quoted], approval: 'design' };
  }
  const current = state.current_stage;
  if (done(current)) {
    const staleNext = REWIND_STAGES.find((id) => stages[id]?.stale);
    if (staleNext) return { stageId: staleNext, args: ['--stage-id', staleNext], approval: 'stage' };
    const requirementIndex = PRE_SPEC_STAGES.indexOf(current);
    if (requirementIndex >= 0) {
      const next = PRE_SPEC_STAGES[requirementIndex + 1] || TACTICAL_IMPLEMENTATION_STAGES[0];
      if (next) return { stageId: next, args: ['--stage-id', next], approval: 'stage' };
    }
    const implementationIndex = TACTICAL_IMPLEMENTATION_STAGES.indexOf(current);
    if (implementationIndex >= 0) {
      if (current === 'tactical-code') {
        if (!root) return { error: 'The current workspace is required to find the next ready ticket.' };
        try {
          const context = JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-context.mjs'), '--verbose'], { cwd: root, encoding: 'utf8' }));
          const blockedPlan = stages['tactical-code']?.stale?.blocked_plan_id;
          // The runner's own choice (nextReadyTicketForRunner): a frontend ticket waits for the frontend-design workflow and is not
          // offered, and ready non-frontend tickets go as one batch. context.ready_tickets lists frontend tickets too, and approving
          // a tactical-code result once launched one, which the launch refused (FRONTEND_ORDER) and stopped the workflow.
          const batch = context.plan_set_id ? (nextReadyTicketForRunner(root, context.plan_set_id) || '').split(',').filter(Boolean) : [];
          const ticket = batch.length ? [...batch.filter((id) => id === blockedPlan), ...batch.filter((id) => id !== blockedPlan)].join(',') : null;
          if (ticket) return { stageId: 'tactical-code', args: ['--stage-id', 'tactical-code', '--plan', ticket], approval: 'stage' };
          // Only frontend tickets left: the first one's next step (frontend-implementation, visual review, then tactical-code).
          const route = context.plan_set_id ? frontendTicketRoute({ state, readyFrontend: readyFrontendTickets(root, context.plan_set_id),
            planOf: (id) => stages[id]?.execution_id ? planOfExecution(root, stages[id].execution_id) : null }) : null;
          if (route) return { stageId: route.stageId, args: ['--stage-id', route.stageId, ...route.args], approval: 'stage' };
          return { acknowledged: true, completion: true, stageId: current, since: stages['tactical-code']?.finished_at || stages['tactical-code']?.started_at, next: 'Approval recorded. No ready ticket remains; run `node .harness/scripts/harness.mjs next` and the runner runs the workflow completion check itself.' };
        } catch (error) { return { error: `Could not determine the next workflow step after approval: ${error.message}` }; }
      }
      const next = TACTICAL_IMPLEMENTATION_STAGES[implementationIndex + 1];
      if (next) return { stageId: next, args: ['--stage-id', next], approval: 'stage' };
      return { acknowledged: true, stageId: current, next: 'Approval received. Inspect the current workflow context and run its completion gate.' };
    }
  }
  if (['frontend-implementation', 'frontend-visual-review'].includes(current) && done(current)) return { acknowledged: true, stageId: current, next: 'Approval received. The runner continues with the next frontend ticket step.' };
  return { error: 'No stage is waiting for a user answer or approval. Run harness-context.mjs for the current state.' };
}

// Finished work the user may ask to change. implement-wrapper revisions need a plan and receipt, so they use launch.
const revisableStages = (state) => [...REQUIREMENTS_REVISION_STAGES, ...TACTICAL_DESIGN_STAGES, ...TACTICAL_IMPLEMENTATION_REVISION_STAGES].filter((id) => state?.stages?.[id]?.execution_id);

// `revise <stage-id>`: the orchestrator names the owning stage; a revision never approves anything.
// The ticket ids of a tactical-code execution (its batch, or the single plan), read from its recorded input.
function planIdsOfExecution(root, executionId) {
  const script = 'const {findExecutionInput}=await import(process.argv[1]); const r=await findExecutionInput(process.argv[2],process.argv[3]); const c=r?.input?.context||{}; process.stdout.write(JSON.stringify(c.plan_ids?.length?c.plan_ids:(c.plan_id?[c.plan_id]:[])));';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, new URL('./execution-input.mjs', import.meta.url).href, root, executionId], { cwd: root, encoding: 'utf8', timeout: 30000 });
  if (child.error || child.status !== 0) return [];
  try { const ids = JSON.parse(child.stdout); return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : []; } catch { return []; }
}

// The finished ticket result the runner asks the user to approve: the user may change it instead of approving it.
const ticketResultPending = (state) => {
  const entry = state?.stages?.['tactical-code'];
  return state?.current_stage === 'tactical-code' && entry?.execution_id && entry.status === 'completed' && entry.code === 'OK' && !entry.stale && !lastTicketApproved(entry);
};

// The stage ids `reply --revise-stage` accepts now (same list resolveRevision validates against).
export function revisableStageIds(root) {
  const state = readWorkflowState(root);
  return state?.stages ? [...revisableStages(state), ...(state.stages['frontend-design-brief']?.execution_id ? ['frontend-design-brief'] : []), ...(ticketResultPending(state) ? ['tactical-code'] : [])] : [];
}

// A request only to run a stage again is not design input: the stage gets this text instead of the user's words.
export const RERUN_FEEDBACK = 'The user asked to run this stage again. No change to the documents was requested.';

export function resolveRevision(root, text, stageId = null, { rerun = false } = {}) {
  const state = readWorkflowState(root);
  if (!state?.stages) return { error: '이 worktree에서 workflow 상태를 찾지 못했습니다.' };
  const pendingTicket = ticketResultPending(state);
  const stages = [...revisableStages(state), ...(pendingTicket ? ['tactical-code'] : [])];
  // A revision naming a merged stage's old part id (e.g. tactical-data) targets the merged stage (interface).
  if (typeof stageId === 'string') stageId = canonicalStageId(stageId);
  if (!stages.includes(stageId)) return { clarification: `${stageId ? `${stageId} cannot be revised now.` : 'No owning stage was declared.'} Choose the stage that owns the change and declare revise <stage-id>. Stages that can be revised: ${stages.join(', ') || 'none yet'}.`, revisable_stages: stages, revision: true };
  // The same ticket(s) run again update-forward from their own result and commit; no approval is recorded.
  const plan = stageId === 'tactical-code' ? planIdsOfExecution(root, state.stages[stageId].execution_id).join(',') : '';
  if (stageId === 'tactical-code' && !plan) return { clarification: 'tactical-code의 직전 실행에서 티켓 id를 찾지 못해 이 수정을 시작하지 않았습니다.', revisable_stages: stages.filter((id) => id !== 'tactical-code'), revision: true };
  return { stageId, since: state.stages[stageId].finished_at || state.stages[stageId].started_at, args: ['--stage-id', stageId, ...(plan ? ['--plan', plan] : []), '--user-revision', 'true', '--feedback', rerun ? RERUN_FEEDBACK : String(text).trim()], revision: true };
}

// `--revise-stages '[{"stage":"<id>","feedback":"<text>"}]'`: one user revision naming several owner stages. The earliest stage
// runs with its own feedback; the others are stored as directives on their stale records (see stage-reopen.mjs).
// Only requirements revision stages qualify, because the stale marks that carry the directives are written for them.
export function resolveRevisionDirectives(root, request) {
  const state = readWorkflowState(root);
  if (!state?.stages) return { error: '이 worktree에서 workflow 상태를 찾지 못했습니다.' };
  const eligible = revisableStages(state).filter((id) => REQUIREMENTS_REVISION_STAGES.includes(id));
  let entries;
  try { entries = parseRevisionDirectives(request, eligible); }
  catch (error) { return { error: error.message, revisable_stages: eligible }; }
  const [owner, ...rest] = entries;
  const directives = Object.fromEntries(entries.map(({ stage, feedback }) => [stage, feedback]));
  return { stageId: owner.stage, args: ['--stage-id', owner.stage, '--user-revision', 'true', '--feedback', owner.feedback, '--revision-directives', JSON.stringify(directives)], revision: true, stages: [owner.stage, ...rest.map((entry) => entry.stage)] };
}

// What the user says when they let a stage run again is marked in its feedback, so that every later step can find it without reading meaning
// into the text around it: the assignment shows it whole, and a trimmed older feedback keeps it.
const USER_WORDS = /<user_words>\n([\s\S]*?)\n<\/user_words>/g;
export const saidByUser = (words) => { const text = String(words ?? '').replace(/<\/?user_words>/g, '').trim(); return text ? `<user_words>\n${text}\n</user_words>` : ''; };
export const userWordsIn = (text) => [...new Set([...String(text ?? '').matchAll(USER_WORDS)].map(([, words]) => words.trim()).filter(Boolean))];
