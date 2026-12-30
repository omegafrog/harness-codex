import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './support/temp-dir.mjs';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { STAGE_CONTRACT } from '../.harness/src/installer/stage-contract.mjs';
import { classifyQuestions, clearQuestionRounds, evaluateQuestionConvergenceGate, recordPendingQuestionRound, keptLateGapDecision, lateQuestionsWorkerFeedback, questionConvergenceInstruction, readQuestionRounds, verifiedLateGapQuestions } from '../.harness/src/workflow/question-convergence.mjs';
import { highGapRefs } from '../.harness/src/workflow/requirements-document-gate.mjs';

const STAGE = 'requirements';
const q = (title, follows_from) => ({ question_id: title, title, ...(follows_from ? { follows_from } : {}) });

async function workspace() {
  const root = await tempDir('harness-question-convergence-');
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  return root;
}
async function chain(root, executions) {
  await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ stages: { [STAGE]: { execution_id: executions.at(-1), attempts: executions.slice(0, -1).map((execution_id) => ({ execution_id })) } } }));
}
async function answered(root, executionId, questionIds) {
  await mkdir(join(root, '.io/runtime/executions', executionId), { recursive: true });
  await writeFile(join(root, '.io/runtime/executions', executionId, 'answers.json'), JSON.stringify(questionIds.map((question_id) => ({ question_id, answer: 'yes' }))));
}
const waiting = (questions) => ({ status: 'waiting', code: 'USER_DECISION_REQUIRED', result: { questions } });
const input = (execution_id, context = {}) => ({ execution_id, skill: STAGE, context: { stage_id: STAGE, ...context } });

test('the stage contract and question schema carry follows_from', async () => {
  assert.match(STAGE_CONTRACT, /follows from an answer lists that answer's question id in `follows_from`/);
  const schema = JSON.parse(await readFile(new URL('../.harness/schemas/question.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.follows_from.type, 'array');
});

test('classification reads structural ids only', () => {
  const { late, followOn } = classifyQuestions([q('a', ['e1:1']), q('b', ['e1:1', 'e1:9']), q('c', []), q('d')], new Set(['e1:1']));
  assert.deepEqual(followOn.map((x) => x.title), ['a']);
  assert.deepEqual(late.map((x) => x.title), ['b', 'c', 'd']);
});

test('a first-pass result is not affected', async () => {
  const root = await workspace();
  await chain(root, ['e1']);
  assert.equal(await evaluateQuestionConvergenceGate({ root, input: input('e1'), envelope: waiting([q('x'), q('y')]) }), null);
  assert.equal(await readQuestionRounds(root, STAGE), 0);
});

test('follow-on-only continuations pass repeatedly without counting', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'e3', 'e4']);
  await answered(root, 'e2', ['e1:1']);
  await answered(root, 'e3', ['e2:1']);
  await answered(root, 'e4', ['e3:1']);
  for (const [id, from] of [['e2', 'e1:1'], ['e3', 'e2:1'], ['e4', 'e3:1']]) {
    const verdict = await evaluateQuestionConvergenceGate({ root, input: input(id), envelope: waiting([q(`f-${id}`, [from])]) });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.late.length, 0);
  }
  assert.equal(await readQuestionRounds(root, STAGE), 0);
});

test('failed submission and an unanswered recorded question do not consume a round on retry', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'e3']);
  await answered(root, 'e2', ['e1:1']);
  const first = await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('e2:1')]) });
  assert.equal(first.ok, true);
  // A later finish or result write can fail before this verdict is recorded.
  assert.equal((await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('e2:1')]) })).ok, true);
  assert.equal(await readQuestionRounds(root, STAGE), 0);
  await recordPendingQuestionRound(root, input('e2'), first);
  // A recorded question can still be interrupted before an answer arrives.
  await answered(root, 'e3', ['e1:1']);
  assert.equal((await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([q('e3:1')]) })).ok, true);
  assert.equal(await readQuestionRounds(root, STAGE), 0);
});

test('a first late round passes and is counted; a second is refused with a two-choice user_decision; the override passes once; OK clears', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'e3', 'e4']);
  await answered(root, 'e2', ['e1:1']);
  const first = await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('e2:1'), q('follow', ['e1:1'])]) });
  assert.equal(first.ok, true);
  assert.equal(await readQuestionRounds(root, STAGE), 0, 'evaluation alone does not consume a round');
  await recordPendingQuestionRound(root, input('e2'), first);
  await answered(root, 'e3', ['e2:1']);

  const second = await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([q('late two'), q('late three', ['e9:1'])]) });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'LATE_QUESTIONS');
  assert.deepEqual(second.error.why, { round: 2, late_count: 2, late_titles: ['late two', 'late three'] });
  assert.deepEqual(second.error.user_decision.choices.map((choice) => choice.id), ['decide_as_agent_defaults', 'keep_asking']);
  assert.match(second.error.user_decision.choices[0].effect, /요청 해석\(에이전트 제안\)/);
  assert.equal(second.error.user_decision.choices[1].flag, '--allow-late-questions true');
  assert.equal(await readQuestionRounds(root, STAGE), 1);

  const overridden = await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([q('e3:1')]), allowLate: true });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.overridden, true);
  await recordPendingQuestionRound(root, input('e3'), overridden);
  await answered(root, 'e4', ['e3:1']);
  const again = await evaluateQuestionConvergenceGate({ root, input: input('e4'), envelope: waiting([q('late four')]) });
  assert.equal(again.ok, false);
  assert.equal(await readQuestionRounds(root, STAGE), 2);

  await clearQuestionRounds(root, STAGE);
  assert.equal(await readQuestionRounds(root, STAGE), 0);
  const fresh = await evaluateQuestionConvergenceGate({ root, input: input('e4'), envelope: waiting([q('late four')]) });
  assert.equal(fresh.ok, true);
});

test('a reopen starts a new chain with a fresh counter', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'r1']);
  await answered(root, 'e2', ['e1:1']);
  await answered(root, 'r1', ['e1:1']);
  assert.equal((await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('late')]) })).ok, true);
  const reopened = await evaluateQuestionConvergenceGate({ root, input: input('r1', { reopen: { owner: STAGE } }), envelope: waiting([q('late again')]) });
  assert.equal(reopened.ok, true);
  assert.equal(await readQuestionRounds(root, STAGE), 0);
});

test('finish stops a second late round for the orchestrator with both choices, and each choice flag runs its path', async (t) => {
  const request = '게시글 삭제 기능을 추가해줘';
  const flow = await consumerWorkflow(t, request);
  const stage = 'discover';
  const begun = await flow.beginStage(stage);
  const id = begun.prepared.input.execution_id;
  const io = (...parts) => join(flow.workspace, '.io/runtime', ...parts);
  // This execution continues after answers, and the chain already used its one late round.
  await mkdir(io('executions', id), { recursive: true });
  await writeFile(io('executions', id, 'answers.json'), JSON.stringify([{ question_id: 'earlier:1', answer: 'yes' }]));
  await mkdir(io('question-convergence'), { recursive: true });
  await writeFile(io('question-convergence', `${stage}.json`), JSON.stringify({ stage_id: stage, chain_start: null, late: 1 }));
  const question = {
    question_id: 'late', title: '[BIZ-02] 공개 범위는 어떤 단위로 정하나요?',
    context: { settled_rules: ['소유자가 공개 범위를 정한다'], why_now: '데이터 모델을 정하려면 단위가 필요하다' },
    options: [
      { id: 'per_item', label: '하나씩', consequence: '항목마다 범위', effect: '항목마다 따로 바꾼다', example: '두 항목 중 하나만 공개한다', evidence: [], excludes: [], scope_effect: 'within' },
      { id: 'per_owner', label: '묶음', consequence: '소유자 하나의 범위', effect: '한 번 바꾸면 모두 바뀐다', example: '두 항목은 늘 같은 범위다', evidence: [], excludes: [], scope_effect: 'within' },
    ],
    recommended_option_id: 'per_item', rationale: '요구사항은 항목 단위만 말한다', decision_kind: null,
  };
  const waitingResult = { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문', files: { [flow.specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(request) }, questions: [question] };
  const finish = (...flags) => spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-native-stage.mjs'), 'finish', ...begun.base, ...flags], { cwd: flow.workspace, encoding: 'utf8' });
  const stageState = async () => JSON.parse(await readFile(io('orchestrator/state.json'), 'utf8')).stages[stage];

  await flow.submitStage(begun, waitingResult);
  const outputPath = begun.started.output_path ?? io('executions', id, 'output.json');
  const output = await readFile(outputPath, 'utf8');
  const refused = finish();
  assert.notEqual(refused.status, 0);
  const body = JSON.parse(refused.stderr.trim().split('\n').at(-1));
  assert.equal(body.code, 'LATE_QUESTIONS', refused.stderr);
  assert.deepEqual(body.user_decision.choices.map(({ id: choice }) => choice), ['decide_as_agent_defaults', 'keep_asking']);
  assert.match(body.user_decision.choices[0].next, new RegExp(`finish --execution-id ${id} --late-questions-as-defaults true$`));
  assert.match(body.user_decision.choices[1].next, new RegExp(`finish --execution-id ${id} --allow-late-questions true$`));
  assert.equal((await stageState()).status, 'running', 'the stage keeps running');
  assert.equal(await readFile(outputPath, 'utf8'), output, 'the submitted output stays in place');

  // A runner-owned finish is not the user's decision: no user_decision, the orchestrator runs harness.mjs next.
  const runner = spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-native-stage.mjs'), 'finish', ...begun.base], { cwd: flow.workspace, encoding: 'utf8', env: { ...process.env, HARNESS_RUNNER_FINISH: '1' } });
  assert.notEqual(runner.status, 0);
  const owned = JSON.parse(runner.stderr.trim().split('\n').at(-1));
  assert.equal(owned.code, 'LATE_QUESTIONS', runner.stderr);
  assert.equal(owned.runner_owned, true);
  assert.equal(owned.user_decision, undefined);
  assert.equal(owned.next, 'node .harness/scripts/harness.mjs next');
  assert.deepEqual(owned.late_questions.late_titles, [question.title]);

  // Choice (a): the late items go back to the worker as repair feedback.
  const defaults = finish('--late-questions-as-defaults', 'true');
  assert.notEqual(defaults.status, 0);
  assert.match(defaults.stdout, /question_convergence_check/);
  assert.match(defaults.stdout, /요청 해석\(에이전트 제안\)/);
  assert.equal((await stageState()).status, 'running');

  // Choice (b): the round is recorded and the questions go to the user.
  await flow.submitStage(begun, waitingResult);
  const kept = finish('--allow-late-questions', 'true');
  assert.equal(kept.status, 0, kept.stderr || kept.stdout);
  assert.equal(JSON.parse(kept.stdout).code, 'USER_DECISION_REQUIRED');
});

test('a question carrying an already answered question_id is refused by id with QUESTION_ALREADY_ANSWERED', async () => {
  const { evaluateQuestionConvergence: evaluate } = await import('../.harness/src/workflow/question-convergence.mjs');
  const verdict = evaluate({ questions: [{ question_id: 'exec-1:2', title: 'any wording' }, { title: 'new', follows_from: ['exec-1:2'] }], answeredIds: ['exec-1:2'] });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.error.code, 'QUESTION_ALREADY_ANSWERED');
  assert.ok(verdict.error.why && verdict.error.fix);
  assert.deepEqual(verdict.error.question_ids, ['exec-1:2']);
  assert.equal(evaluate({ questions: [{ question_id: 'exec-1:3', title: 'any wording' }], answeredIds: ['exec-1:2'] }).error?.code, undefined);
});

async function gapReview(root, executionId, gaps) {
  await mkdir(join(root, '.io/runtime/executions', executionId), { recursive: true });
  await writeFile(join(root, '.io/runtime/executions', executionId, 'subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'requirements_gap_reviewer', recorded_at: '2026-01-01T00:00:00Z', result: JSON.stringify({ gaps }) })}\n`);
}
const gq = (title, biz, gap) => ({ ...q(title), gap_ref: { biz, gap } });

test('a recorded keep_asking decision is reusable only for its exact late-gap execution', () => {
  const recorded = { asked: { code: 'LATE_GAP_DECISION', execution_id: 'e3' }, handled_as: { status: 'keep_asking', stage_id: STAGE } };
  assert.equal(keptLateGapDecision(recorded, STAGE, 'e3'), true);
  assert.equal(keptLateGapDecision(recorded, STAGE, 'e4'), false);
  assert.equal(keptLateGapDecision({ ...recorded, handled_as: { ...recorded.handled_as, status: 'stop' } }, STAGE, 'e3'), false);
  assert.equal(keptLateGapDecision({ ...recorded, asked: { ...recorded.asked, code: 'OTHER_ASK' } }, STAGE, 'e3'), false);
});

test('missing review reference is repairable without defaulting a high-impact finding', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'e3']);
  await answered(root, 'e2', ['e1:1']);
  await gapReview(root, 'e3', [{ biz: 'BIZ-01', impact: 'high', scope: 'within', gap: '저장 실패' }]);
  const first = await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('e2:1')]) });
  assert.equal(first.ok, true);
  await recordPendingQuestionRound(root, input('e2'), first);
  await answered(root, 'e3', ['e2:1']);
  const refused = await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([q('저장 실패')]) });
  assert.equal(refused.error.code, 'LATE_QUESTIONS');
  const refs = [...await highGapRefs({ root, executionId: 'e3' })];
  assert.deepEqual(refs, ['BIZ-01#1']);
  assert.match(lateQuestionsWorkerFeedback(['저장 실패'], refs), /BIZ-01#1/);
  assert.match(lateQuestionsWorkerFeedback([], refs), /HIGH findings cannot be defaulted or downgraded/);
  assert.match(lateQuestionsWorkerFeedback([], refs), /Never invent a reference/);
  assert.match(questionConvergenceInstruction(refused), /Never default or downgrade a verified HIGH/);
  assert.equal(verifiedLateGapQuestions([gq('저장 실패', 'BIZ-01', 1)], ['저장 실패'], new Set(refs)), true);
  assert.equal(verifiedLateGapQuestions([gq('저장 실패', 'BIZ-01', 2)], ['저장 실패'], new Set(refs)), false);
  assert.equal(verifiedLateGapQuestions([q('저장 실패')], ['저장 실패'], new Set(refs)), false);
  assert.equal((await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([gq('저장 실패', 'BIZ-01', 1)]) })).ok, true);
});

test('a question citing a HIGH within-request reviewer gap by gap_ref passes once beyond the late limit; the next gap round is late again', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2', 'e3', 'e4']);
  await answered(root, 'e2', ['e1:1']);
  await gapReview(root, 'e1', [
    { biz: 'BIZ-01', impact: 'high', scope: 'within', gap: 'a' },
    { biz: 'BIZ-01', impact: 'low', scope: 'within', gap: 'b' },
    { biz: 'BIZ-02', impact: 'high', scope: 'extends', gap: 'c' },
  ]);
  const first = await evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting([q('e2:1')]) });
  assert.equal(first.ok, true);
  await recordPendingQuestionRound(root, input('e2'), first);
  await answered(root, 'e3', ['e2:1']);
  for (const [biz, gap] of [['BIZ-01', 2], ['BIZ-02', 3], ['BIZ-02', 1]]) {
    const refused = await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([gq('not high', biz, gap)]) });
    assert.equal(refused.ok, false, `${biz}#${gap}`);
    assert.equal(refused.error.code, 'LATE_QUESTIONS');
  }
  const cited = await evaluateQuestionConvergenceGate({ root, input: input('e3'), envelope: waiting([{ ...gq('high gap', 'BIZ-01', 1), question_id: 'e3:1' }]) });
  assert.equal(cited.ok, true);
  assert.deepEqual(cited.gapCited.map((item) => item.title), ['high gap']);
  assert.equal(await readQuestionRounds(root, STAGE), 1);
  await recordPendingQuestionRound(root, input('e3'), cited);
  await answered(root, 'e4', ['e3:1']);
  const again = await evaluateQuestionConvergenceGate({ root, input: input('e4'), envelope: waiting([gq('high gap again', 'BIZ-01', 1)]) });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'LATE_QUESTIONS');
});

test('the question schema and the stage contract carry gap_ref', async () => {
  const schema = JSON.parse(await readFile(new URL('../.harness/schemas/question.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(schema.properties.gap_ref.properties).sort(), ['biz', 'gap']);
  assert.match(STAGE_CONTRACT, /gap_ref/);
});

test('an issue the discussion script wrote is never a late question; one the worker adds still is', async () => {
  const root = await workspace();
  await chain(root, ['e1', 'e2']);
  await answered(root, 'e2', ['e1:1']);
  await writeFile(join(root, '.io/runtime/question-convergence/requirements.json'), '{}').catch(() => {});
  await writeFile(join(root, '.io/runtime/executions/e2/issue-questions.json'), JSON.stringify([{ question_id: 'e2:1' }]));
  const gate = (ids) => evaluateQuestionConvergenceGate({ root, input: input('e2'), envelope: waiting(ids.map((question_id) => ({ question_id, title: question_id }))) });
  assert.deepEqual((await gate(['e2:1'])).late, []);
  assert.deepEqual((await gate(['e2:1', 'e2:2'])).late.map((item) => item.question_id), ['e2:2']);
});
