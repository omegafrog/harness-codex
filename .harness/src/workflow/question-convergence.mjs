// Convergence of question rounds after answers (ADR-015 §3). A continuation that returns USER_DECISION_REQUIRED again may ask
// follow-on questions freely: each lists in `follows_from` the ids `<execution-id>:<n>` of answered questions of this chain. Any other
// question is late. One round with late questions is allowed per chain; a second one is refused unless the caller passes
// `--allow-late-questions true`. The rule reads structural ids only, never question wording.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';
import { findExecutionInput } from './execution-input.mjs';
import { gateError } from './gate-error.mjs';
import { gapRefKey, highGapRefs } from './requirements-document-gate.mjs';

export const LATE_QUESTION_LIMIT = 1;
// A late question whose `gap_ref` names a HIGH, within-request gap of the chain's latest gap review is not late, at most once per chain.
export const GAP_ROUND_LIMIT = 1;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const readJson = async (path) => { try { return JSON.parse(await readFile(typeof path === 'function' ? path() : path, 'utf8')); } catch { return null; } };
const counterPath = (root, stageId, create = false) => sessionOutputPath(root, `runtime/question-convergence/${stageId}.json`, { create });

export const stageIdOf = (input) => input?.context?.stage_id || input?.skill;
const opensChain = (input) => Boolean(input?.context?.reopen || input?.context?.user_revision || input?.context?.revalidation_mark || input?.conversation?.reopen);

// Pure: a question is follow-on when follows_from is non-empty and every id names an answered question of this chain.
export function classifyQuestions(questions, answeredIds) {
  const answered = answeredIds instanceof Set ? answeredIds : new Set(answeredIds);
  const late = [], followOn = [];
  for (const question of Array.isArray(questions) ? questions : []) {
    const from = Array.isArray(question?.follows_from) ? question.follows_from : [];
    (from.length && from.every((id) => typeof id === 'string' && answered.has(id)) ? followOn : late).push(question);
  }
  return { late, followOn };
}

// Pure: decide a continuation's question round. `lateRounds` counts earlier accepted late rounds of this chain.
export function evaluateQuestionConvergence({ questions, answeredIds, lateRounds = 0, allowLate = false, gapRefs = new Set(), gapRounds = 0, discussed = new Set() }) {
  // A question that names, by its own question_id, a question already answered in this chain re-asks it: refused by id, never by wording.
  const answeredSet = answeredIds instanceof Set ? answeredIds : new Set(answeredIds);
  const reasked = (Array.isArray(questions) ? questions : []).map((question) => question?.question_id).filter((id) => typeof id === 'string' && answeredSet.has(id));
  if (reasked.length) {
    return {
      ok: false, late: [], followOn: [], lateRounds,
      error: gateError({
        code: 'QUESTION_ALREADY_ANSWERED',
        why: `Question(s) ${reasked.join(', ')} were already answered in this workflow and are asked again.`,
        fix: `Remove ${reasked.join(', ')} from result.questions and apply the stored answer; ask only a new question, listing the answered ids it builds on in follows_from.`,
        id: reasked[0], question_ids: reasked,
      }),
    };
  }
  const classified = classifyQuestions(questions, answeredIds);
  const { followOn } = classified;
  let gapCited = classified.late.filter((question) => gapRefs.has(gapRefKey(question?.gap_ref)));
  if (gapRounds >= GAP_ROUND_LIMIT) gapCited = [];
  // An issue the stage's own discussion formed is what the stage exists to ask; no answer precedes it.
  let late = classified.late.filter((question) => !gapCited.includes(question) && !discussed.has(question?.question_id));
  const nextGapRounds = gapRounds + (gapCited.length ? 1 : 0);
  if (!late.length) return { ok: true, late, followOn, gapCited, lateRounds, gapRounds: nextGapRounds };
  const round = lateRounds + 1;
  if (round <= LATE_QUESTION_LIMIT || allowLate) return { ok: true, late, followOn, gapCited, lateRounds: round, gapRounds: nextGapRounds, overridden: round > LATE_QUESTION_LIMIT };
  const titles = late.map((question) => question.title);
  return {
    ok: false, late, followOn, gapCited: [], lateRounds, gapRounds,
    error: {
      code: 'LATE_QUESTIONS',
      message: `Question round ${round} after answers still has ${late.length} question(s) that do not follow from an answer of this chain (no \`follows_from\` naming answered question ids). Only ${LATE_QUESTION_LIMIT} such round is allowed.`,
      why: { round, late_count: late.length, late_titles: titles },
      user_decision: {
        question: `답변 이후 ${round}번째 질문 라운드에 답변에서 이어지지 않은 질문 ${late.length}개가 다시 나왔습니다. 어떻게 진행할까요?`,
        choices: [
          { id: 'decide_as_agent_defaults', label: '남은 질문은 에이전트 제안으로 정하고 계속', effect: 'Return the late items to the worker: rerun finish with `--late-questions-as-defaults true`; the worker records each as `요청 해석(에이전트 제안)` and resubmits.', flag: '--late-questions-as-defaults true' },
          { id: 'keep_asking', label: '계속 질문 받기', effect: 'Accept this round anyway: rerun finish with `--allow-late-questions true`.', flag: '--allow-late-questions true' },
        ],
      },
    },
  };
}

// Only after the user chose decide_as_agent_defaults: the late items go back to the worker as repair feedback.
export const questionConvergenceInstruction = (verdict) => `The user chose to settle remaining late questions as agent defaults: this result has ${verdict.late.length} late question(s) (${verdict.late.map((q) => q.title).join('; ')}). Record only low-impact items as \`요청 해석(에이전트 제안)\`. Never default or downgrade a verified HIGH finding: it still needs the user's decision or a justified out-of-scope disposition. Questions following an answer must name that answer's id in \`follows_from\`; questions about verified HIGH gaps must cite the actual review with \`gap_ref\`, subject to the chain's exception limit. Nothing was recorded and the stage is still running.`;

// The feedback a runner-relaunched worker receives after its runner finish was refused for late questions (finding 9):
// the two concrete ways to return a result that passes, consistent with questionConvergenceInstruction.
export const lateQuestionsWorkerFeedback = (titles = [], verifiedGapRefs = []) => `LATE_QUESTIONS: HIGH findings cannot be defaulted or downgraded; they need a user decision or justified scope exclusion. Match the actual latest review and add its exact \`gap_ref\`; verified high gap references: ${verifiedGapRefs.join(', ') || 'none'}. Never invent a reference. The gap exception is limited per chain. For a question genuinely following an answer, use its id in \`follows_from\`. Only low-impact items may become \`요청 해석(에이전트 제안)\`. Questions: ${titles.join('; ') || 'late questions'}.`;

export function verifiedLateGapQuestions(questions, lateTitles, refs) {
  if (!Array.isArray(questions) || !Array.isArray(lateTitles) || !lateTitles.length) return false;
  const matching = questions.filter((question) => lateTitles.includes(question.title));
  return matching.length === lateTitles.length && matching.every((question) => refs.has(gapRefKey(question.gap_ref)));
}

// A keep_asking reply stays authoritative across a failed finish attempt. The runner may retry
// that exact execution, but must not replay the user ask or apply the choice to another stage.
export function keptLateGapDecision(previousReply, stageId, executionId) {
  return previousReply?.asked?.code === 'LATE_GAP_DECISION' &&
    previousReply.asked.execution_id === executionId &&
    previousReply.handled_as?.stage_id === stageId &&
    previousReply.handled_as?.status === 'keep_asking';
}

// The refusal the orchestrator receives (finish exits non-zero, nothing recorded, the submitted output stays in place):
// the user picks one choice and the orchestrator runs that choice's command.
// A runner-owned execution (E2E finding 14) is not the user's to decide: the runner relaunches the worker with the refusal as
// feedback, so the orchestrator is told to run `harness.mjs next` and gets no user_decision.
export function lateQuestionsRefusal(verdict, finishCommand, { runnerOwned = false } = {}) {
  const { message, why, user_decision } = verdict.error;
  if (runnerOwned) return {
    error: message,
    code: 'LATE_QUESTIONS',
    why: `${message} Late questions: ${why.late_titles.join('; ')}. This execution is runner-owned: the runner returns the late questions to a relaunched worker.`,
    late_questions: why,
    runner_owned: true,
    next: 'node .harness/scripts/harness.mjs next',
  };
  return {
    error: message,
    code: 'LATE_QUESTIONS',
    why: `${message} Late questions: ${why.late_titles.join('; ')}. The stage is still running and the submitted result was not recorded or consumed; the user decides how to continue.`,
    late_questions: why,
    user_decision: { ...user_decision, choices: user_decision.choices.map((choice) => ({ ...choice, next: `${finishCommand} ${choice.flag}` })) },
  };
}

async function chainOf(root, input, stageId) {
  const ids = new Map([[input.execution_id, null]]);
  for (const name of ['workflow.json', 'state.json']) {
    const parsed = await readJson(() => sessionOutputPath(root, `runtime/orchestrator/${name}`, { create: false }));
    if (!parsed) continue;
    const entry = (parsed.state || parsed).stages?.[stageId];
    for (const item of [...(entry?.attempts || []), entry]) if (typeof item?.execution_id === 'string' && SAFE_ID.test(item.execution_id)) ids.set(item.execution_id, item.started_at ?? ids.get(item.execution_id) ?? null);
    break;
  }
  const previous = input?.conversation?.previous_execution_id;
  if (typeof previous === 'string' && SAFE_ID.test(previous) && !ids.has(previous)) ids.set(previous, null);
  // The latest reopen or revision starts a new chain: only it and later executions count.
  let start = null, startAt = -Infinity;
  for (const [id, at] of ids) {
    const own = id === input.execution_id ? input : (await findExecutionInput(root, id).catch(() => null))?.input;
    const time = Date.parse(at ?? '');
    if (opensChain(own) && (id === input.execution_id || (Number.isFinite(time) && time > startAt))) { start = id; startAt = id === input.execution_id ? Infinity : time; }
  }
  const members = [...ids].filter(([id, at]) => start === null || id === input.execution_id || id === start || (Number.isFinite(Date.parse(at ?? '')) && Date.parse(at) >= startAt)).map(([id]) => id);
  return { ids: members, start };
}

async function answeredIn(root, ids) {
  const answered = new Set();
  for (const id of ids) for (const name of ['decision-answers.json', 'answers.json']) {
    const list = await readJson(() => sessionOutputPath(root, `runtime/executions/${id}/${name}`, { create: false }));
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item?.question_id === 'string' && typeof item.answer === 'string' && item.answer.trim() && ids.includes(item.question_id.slice(0, item.question_id.lastIndexOf(':')))) answered.add(item.question_id);
    }
  }
  return answered;
}

const isContinuation = async (root, input) => Array.isArray(input?.answers) && input.answers.length > 0
  || Array.isArray(await readJson(() => sessionOutputPath(root, `runtime/executions/${input.execution_id}/answers.json`, { create: false })));

// Finish gate. Returns null when the rule does not apply (not a USER_DECISION_REQUIRED continuation), else the verdict.
// An accepted late round is counted on the stage's counter file; it is keyed by the chain start, so a reopen or revision resets it.
export async function evaluateQuestionConvergenceGate({ root, input, envelope, allowLate = false }) {
  const stageId = stageIdOf(input);
  if (!stageId || envelope?.code !== 'USER_DECISION_REQUIRED') return null;
  const questions = envelope?.result?.questions;
  if (!Array.isArray(questions) || !questions.length || !await isContinuation(root, input)) return null;
  const chain = await chainOf(root, input, stageId);
  let stored = await readJson(() => counterPath(root, stageId));
  const answeredIds = await answeredIn(root, chain.ids);
  if (stored?.chain_start === chain.start && stored.pending?.question_ids?.some((id) => answeredIds.has(id))) {
    stored = { ...stored, late: stored.pending.late, gap: stored.pending.gap, pending: null };
    await writeFile(counterPath(root, stageId), JSON.stringify(stored, null, 2) + '\n');
  }
  const sameChain = stored && stored.chain_start === chain.start;
  const lateRounds = sameChain && Number.isInteger(stored.late) ? stored.late : 0;
  const gapRounds = sameChain && Number.isInteger(stored.gap) ? stored.gap : 0;
  const gapRefs = questions.some((question) => gapRefKey(question?.gap_ref)) ? await highGapRefs({ root, executionId: input.execution_id }).catch(() => new Set()) : new Set();
  // Written by the discussion script, never by the worker.
  const issues = await readJson(() => sessionOutputPath(root, `runtime/executions/${input.execution_id}/issue-questions.json`, { create: false }));
  const discussed = new Set((Array.isArray(issues) ? issues : []).map((question) => question?.question_id));
  const verdict = evaluateQuestionConvergence({ questions, answeredIds, lateRounds, allowLate, gapRefs, gapRounds, discussed });
  return { ...verdict, stage: stageId, chain_start: chain.start, previous_late: lateRounds, previous_gap: gapRounds };
}

// Only a successfully recorded question can be pending; it consumes a round once the user answers it.
export async function recordPendingQuestionRound(root, input, verdict) {
  if (!verdict?.ok || !(verdict.late.length || verdict.gapCited.length)) return;
  const questionIds = [...verdict.late, ...verdict.gapCited].map((q) => q.question_id).filter((id) => typeof id === 'string');
  if (!questionIds.length) return;
  const path = counterPath(root, verdict.stage, true);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ stage_id: verdict.stage, chain_start: verdict.chain_start, late: verdict.previous_late, gap: verdict.previous_gap, pending: { execution_id: input.execution_id, question_ids: questionIds, late: verdict.lateRounds, gap: verdict.gapRounds } }, null, 2) + '\n');
}

// Clear the stage's counter when it completes OK.
export async function clearQuestionRounds(root, stageId) {
  if (!stageId) return;
  try { await rm(counterPath(root, stageId), { force: true }); } catch { /* no counter */ }
}

export const readQuestionRounds = async (root, stageId) => (await readJson(() => counterPath(root, stageId)))?.late ?? 0;
