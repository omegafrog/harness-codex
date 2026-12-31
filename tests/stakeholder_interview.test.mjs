import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withIssueQuestions } from '../.harness/src/stakeholders/issue-questions.mjs';
import { checkDiscussion, openIdeas, renderSections, roundInput } from '../.harness/src/stakeholders/discussion.mjs';
import { confirmInterview, interviewOwed, takeInterview } from '../.harness/src/stakeholders/interview.mjs';
import { assertQuestionContext } from '../.harness/src/workflow/questions.mjs';
import { started } from './support/discussion.mjs';

const option = (id, extra = {}) => ({ id, label: `${id} 모습`, effect: `${id}처럼 들린다`, example: `문을 부수면 ${id}라고 답한다`, ...extra });
const ask = (about, title, extra = {}) => ({ about, title, why: '답에 따라 바꿀 자리가 달라집니다.', options: [option('a'), option('b')], recommended_option_id: 'a', rationale: '요청과 가깝습니다.', ...extra });
const rule = [{ rule: 'BR-01', text: '파티를 고르면 세션이 열린다' }];
const MOMENTS = [
  { id: 'M-01', name: '세션을 만든다', state: 'keep', text: '파티를 고르면 열린다', settled: rule },
  { id: 'M-02', name: '첫 장면을 듣는다', state: 'open', goal: 'INT-01' },
  { id: 'M-03', name: '행동을 말한다', state: 'open' },
];
const run = (ledger, input, executionId, words = null) => takeInterview(ledger, input, { executionId, inputs: words ? Object.entries(words).map(([id, text]) => ({ input: id, words: text })) : [], sources: Object.keys(words ?? {}) });
const asking = () => run(started('모험 대화를 개선한다'), { moments: MOMENTS, questions: [ask('M-02', '첫 장면에서 무엇이 아쉬웠나요?')], handled: [{ input: 'feedback', into: ['M-02'] }] }, 'r1', { feedback: '대화 개선부터' });

test('a new idea or goal needs an interview, a condition alone does not', () => {
  assert.equal(interviewOwed(started('x', null), []), true);
  assert.equal(interviewOwed(started(), [{ id: 'INT-09', kind: 'goal' }]), true);
  assert.equal(interviewOwed(started(), [{ id: 'INT-09', kind: 'must' }]), false);
});

test('the walk names every step, only the user changes one, and nothing open is passed over', () => {
  const no = (input, words) => { try { run(started(), input, 'r1', words); } catch (error) { return error.message; } return ''; };
  assert.match(no({ moments: MOMENTS.slice(0, 2), questions: [ask('M-02', '왜요?')] }), /at least 3/);
  assert.match(no({ moments: MOMENTS }), /still open: M-02 첫 장면을 듣는다; M-03/);
  assert.match(no({ moments: [...MOMENTS.slice(0, 2), { ...MOMENTS[2], state: 'change', text: '선택지를 준다', source: 'r1:9' }] }), /only the user says/);
  assert.match(no({ moments: [{ ...MOMENTS[0], settled: [] }, ...MOMENTS.slice(1)] }), /keep needs a rule/);
  assert.match(no({ moments: MOMENTS, questions: [ask('M-01', '세션은요?')] }), /names one open moment/);
  assert.match(no({ moments: MOMENTS, questions: ['1', '2', '3', '4'].map((n) => ask('M-02', n)) }), /at most 3/);
  assert.match(no({ moments: MOMENTS, questions: [ask('M-02', '왜요?')] }, { feedback: '대화가 어색하다' }), /The user said: 대화가 어색하다/);
});

test('the first questions say which goal they serve, and ask at once how the user sees that a new one is reached', () => {
  const goal = { id: 'INT-06', kind: 'goal', text: '대화가 이어진다', unknown: true }, moments = [MOMENTS[0], { ...MOMENTS[1], goal: 'INT-06' }, MOMENTS[2]];
  const first = (input) => run(started(), { moments, handled: [], ...input }, 'r1');
  assert.throws(() => first({ questions: [ask('M-02', '왜요?')] }), /M-02: goal names the goal it serves/);
  assert.throws(() => first({ items: [goal], questions: [ask('M-02', '왜요?')] }), /how the user would see[\s\S]*INT-06/);
  assert.deepEqual(first({ items: [goal], questions: [ask('M-02', '왜요?'), ask('INT-06', '무엇을 보면 좋아졌다고 느끼나요?')] }).ledger.interview.asked.map((item) => item.about), ['M-02', 'INT-06']);
});

test('the answers lead to the next questions, and the confirmed whole is what the roles discuss', () => {
  const { ledger, questions } = asking();
  assert.doesNotThrow(() => assertQuestionContext(questions, { skill: 'discover' }));
  assert.match(questions[0].context.settled_rules[0], /세션을 만든다 → \[첫 장면을 듣는다\] → 행동을 말한다/);
  assert.match(questions[0].context.why_now, /그만/);
  assert.throws(() => roundInput(ledger, 'LENS-TECH', 1), /interview with the user is not finished/);
  const analysis = renderSections(ledger), codes = (status) => checkDiscussion({ ledger, analysis, status, questions }).map((item) => item.code);
  assert.deepEqual([codes('action_required'), codes('completed')], [[], ['INTERVIEW_OPEN']]);

  const words = { 'r1:1': '무엇을 할 수 있는지 안 알려 준다' };
  const opening = { id: 'M-02', goal: 'INT-06', state: 'change', text: '첫 장면 끝에 할 수 있는 일을 알려 준다', source: 'r1:1' };
  assert.throws(() => run(ledger, { moments: [opening], handled: [{ input: 'r1:1', into: ['M-02'] }], questions: [ask('M-03', '첫 장면에서 무엇이 아쉬웠나요?')] }, 'r2', words), /asked before/);
  const second = run(ledger, { moments: [opening], handled: [{ input: 'r1:1', into: ['M-02'] }], questions: [ask('M-03', '행동 뒤에는 무엇을 듣고 싶나요?')] }, 'r2', words).ledger;
  const goal = { id: 'INT-06', kind: 'goal', text: '플레이어가 다음에 할 일을 안다', source: 'r2:1', measure: '되묻지 않고 다음 행동을 말한다', measure_quote: '되묻지 않으면' };
  const last = { moments: [{ id: 'M-03', state: 'out', text: '지금 방식 유지', source: 'r2:1' }], items: [goal], handled: [{ input: 'r2:1', into: ['M-03', 'INT-06'] }] };
  assert.throws(() => run(second, { ...last, items: [{ ...goal, measure_quote: '빨라지면' }] }, 'r3', { 'r2:1': '되묻지 않으면 돼. 나머지는 그대로' }), /measure_quote copies/);
  const summed = run(second, last, 'r3', { 'r2:1': '되묻지 않으면 돼. 나머지는 그대로' });
  assert.match(summed.questions[0].title, /의도 확인/);
  assert.match(summed.questions[0].options[0].consequence, /첫 장면을 듣는다: 바꾼다 — 첫 장면 끝에[^\n]*\n행동을 말한다: 이번에 다루지 않음/);
  assert.throws(() => confirmInterview(summed.ledger, { source: 'r2:1' }, { sources: ['r2:1'] }), /source is the question that confirms/);

  const done = confirmInterview(summed.ledger, { source: 'r3:1' }, { sources: ['r3:1'] });
  assert.deepEqual(openIdeas(done).filter((idea) => idea.moment).map((idea) => [idea.name, idea.goal]), [['첫 장면을 듣는다', 'INT-06']]);
  assert.ok(!done.ideas.some((idea) => idea.name.startsWith('달성 방법')), 'the goal is discussed at its moments');
  const role = roundInput(done, 'LENS-DOMAIN', 1);
  assert.equal(role.intent.at(-1).text, goal.text);
  assert.deepEqual([role.experience.map((item) => item.now), role.user_said.map((item) => item.words)], [['지금대로', '바꾼다', '이번에 다루지 않음'], ['대화 개선부터', words['r1:1'], '되묻지 않으면 돼. 나머지는 그대로']]);
  assert.match(renderSections(done), /### 쓰는 사람이 겪는 일[\s\S]*\| 3 \| 행동을 말한다 \| 이번에 다루지 않음 \|/);

  // A later interview changes a part the roles already discussed: that part is open again, under its own name and id.
  const before = { ...done, ideas: done.ideas.map((idea) => ({ ...idea, discussed: true })) }, id = before.ideas.find((idea) => idea.moment === 'M-02').id;
  const later = run(before, { moments: [{ ...opening, text: '첫 장면 끝에 갈 수 있는 길을 보여 준다', source: 'feedback' }], handled: [{ input: 'feedback', into: ['M-02'] }] }, 'r4', { feedback: '갈 수 있는 길을 보여 줘' });
  const renewed = confirmInterview(later.ledger, { source: 'r4:1' }, { sources: ['r4:1'] });
  assert.equal(renewed.ideas.length, before.ideas.length);
  assert.deepEqual(openIdeas(renewed).map((idea) => [idea.id, idea.quote]), [[id, '첫 장면 끝에 갈 수 있는 길을 보여 준다']]);
  assert.match(openIdeas(renewed)[0].again, /바꿨다/);
});

test('what was written down wrongly goes when the user says so, and only that', () => {
  const { ledger } = asking(), words = { 'r1:1': '그건 내 뜻이 아니야' };
  const wrong = run(ledger, { items: [{ id: 'INT-07', kind: 'must', text: '대비하지 않는다', source: 'r1:1' }], handled: [{ input: 'r1:1', into: ['INT-07'] }], questions: [ask('M-03', '무엇을 듣고 싶나요?')] }, 'r2', words).ledger;
  const fixed = run(wrong, { remove: ['INT-07'], handled: [{ input: 'r2:1', into: ['INT-07'] }], questions: [ask('M-03', '그럼 무엇인가요?')] }, 'r3', { 'r2:1': '반대로 적었어' }).ledger;
  assert.deepEqual(fixed.interview.items, []);
  assert.throws(() => run(wrong, { remove: ['INT-01'], handled: [{ input: 'r2:1', into: ['INT-01'] }], questions: [ask('M-03', '네?')] }, 'r3', { 'r2:1': '빼' }), /only items and moments this interview wrote/);
});

test('an answer the user never gave is not kept as their words', () => {
  const { ledger } = asking(), next = (handled, words) => run(ledger, { handled, questions: [ask('M-03', '무엇을 듣고 싶나요?')] }, 'r2', words);
  const kept = next([{ input: 'r1:1', wrong: true }, { input: 'feedback', why: '정정' }], { 'r1:1': '첫 번째 보기', feedback: '그건 내가 고른 게 아니야' }).ledger.interview.answers.map((item) => item.input);
  assert.ok(!kept.includes('r1:1') && kept.includes('r2:feedback'));
  assert.throws(() => next([{ input: 'r1:1', wrong: true }], { 'r1:1': '첫 번째 보기' }), /must say so/);
});

test('the user ends the questions with their own words, and what is open stays visible', () => {
  const { ledger } = asking(), stop = (stopped) => run(ledger, { stopped, handled: [{ input: 'r1:1', why: '질문을 끝낸다' }] }, 'r2', { 'r1:1': '이제 그만' });
  assert.throws(() => stop('충분하다'), /copies the words/);
  assert.match(stop('그만').questions[0].options[0].consequence, /행동을 말한다: 아직 모름/);
});

test('a run that wrote questions is an ask even when it calls itself completed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'interview-questions-'));
  try {
    const done = { schema_version: 1, skill: 'discover', status: 'completed', code: 'OK', result: { status: 'completed', code: 'OK', questions: [] } };
    assert.deepEqual(JSON.parse(withIssueQuestions(JSON.stringify(done), directory, 'r9')), done);
    writeFileSync(join(directory, 'issue-questions.json'), JSON.stringify([{ question_id: 'r9:1', title: '의도 확인' }]));
    const asked = JSON.parse(withIssueQuestions(JSON.stringify(done), directory, 'r9'));
    assert.deepEqual([asked.status, asked.code, asked.result.status, asked.result.code, asked.result.questions.length], ['action_required', 'USER_DECISION_REQUIRED', 'action_required', 'USER_DECISION_REQUIRED', 1]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
