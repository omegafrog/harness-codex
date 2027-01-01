import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ROLE_IDS } from '../.harness/src/stakeholders/discussion.mjs';
import { decidedGaps, eventStormingFirst } from '../.harness/src/stakeholders/event-storming-phase.mjs';
import { activities, agreedOption, emptyStorm, joinSameGaps, recordStormAnswers, recordStormReply, requirementsGap, sameRefusal, stormDocument, stormJobs, stormQuestions, stormReview, stormStep } from '../.harness/src/stakeholders/event-storming.mjs';
import { stormBoard } from '../.harness/src/stakeholders/storm-board.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { questionContextProblems } from '../.harness/src/workflow/questions.mjs';
import { evaluateTacticalDesignGate } from '../.harness/src/workflow/domain-model-gate.mjs';
import { revisionBrief } from '../.harness/src/workflow/requirements-brief.mjs';

const biz = (n, extra = '') => `### BIZ-0${n} 업무 ${n} (SD-01)\n\n**목적**: 준비\n\n#### 핵심 규칙: 준비\n\n##### INV-0${n} 준비 시작\n- 등록하면 준비${extra}\n\n#### 완료 조건\n\n##### AC-0${n} 준비 완료\n- 결과: 완료\n\n`;
const spec = (extra) => `# 요구사항 명세\n\n## 2. 업무\n\n${biz(1, extra)}${biz(2)}## 6. 공통\n\n### 6.1 범위\n\n없음\n`;
const cards = Object.fromEntries(ROLE_IDS.map((id) => [id, `card ${id}`]));
const option = (id, more = {}) => ({ id, label: `안 ${id}`, rule: `규칙 ${id}`, effect: `효과 ${id}`, example: `예 ${id}`, ...more });
const gapOf = (n) => ({ case: `준비${n} 중에 삭제`, problem: '되살아날 수 있음', kind: 'missing', refs: [`INV-0${n}`], raised_by: ['LENS-TECH'], options: [option('O1'), option('O2')] });
const command = (text, events, more = {}) => ({ actor: '플레이어', command: text, information: ['등록 자격'], rules: [], events: events.map(([event, when = '', next = '']) => ({ event, when, next })), ...more });
const paths = (n, refs = [`INV-0${n}`]) => [{ name: '준비', each: '', steps: [command('등록한다', [[`준비${n}이 끝남`, '자격이 있음'], [`준비${n}이 거절됨`, '자격이 없음', '중단']], { rules: refs }), { policy: '준비가 끝날 때마다 알린다', rules: [`INV-0${n}`] }, command('알린다', [['알림이 전달됨']], { actor: '알림 발송기' })] }];
const num = (id) => Number(id.slice(4));
// What a reader answers to a job, whatever step it is of.
const answer = ({ input }, pick = {}) => {
  const given = pick[input.task]?.(input), n = input.activity && num(input.activity.id), say = (value) => JSON.stringify({ job: input.job, ...value, ...given });
  if (input.task === 'split') return say({ flows: input.activities.map(({ id, text }) => ({ biz: id, name: '준비', starts: '등록이 필요해짐', ends: '알림이 전달됨', decisions: [], rules: [...new Set([...text.matchAll(/^##### ((?:INV|EX)-\d+)/gm)].map((item) => item[1]))] })), without_flow: input.decisions.map(({ id }) => ({ id, why: '다른 업무' })) });
  if (input.task === 'find') return say({ events: [{ flow: '준비', event: '끝남', by: '플레이어', refs: [`INV-0${n}`] }], open: [] });
  if (input.task === 'timeline') return say({ events: input.flows.map((flow, at) => ({ key: `T${at + 1}`, flow: flow.name, event: `준비${n}이 끝남`, by: '플레이어', after: [], when: '', refs: [`INV-0${n}`] })), gaps: [gapOf(n)] });
  if (input.task === 'build') return say({ paths: paths(n, input.own_rules), left_out: [], gaps: [] });
  if (input.task === 'read') return say({ stance: 'agree', points: [] });
  if (input.task === 'amend') return say({ paths: input.present.paths, gaps: [], answers: input.points.map((item) => ({ point: item.id, done: true, answer: '고쳤다' })) });
  if (input.task === 'update') { const [first] = input.present, [path] = structuredClone(first.paths); path.steps[0].rules.push(...input.without_step); return say({ flows: [{ ...first, paths: [path] }], done: input.changes.map((change) => ({ change: change.id, at: [path.steps[0].command] })), untouched: [], beyond: input.changed.map((item) => item.rule), gaps: [] }); }
  if (input.task === 'recheck') return say({ points: [] });
  if (input.task === 'probe') return say({ stance: 'agree', points: [], gaps: [] });
  if (input.task === 'check') return JSON.stringify({ job: input.job, checked: input.gaps.map((gap) => pick.checked?.(gap) ?? { gap: gap.id, verdict: 'open', nearest: { rule: `INV-${gap.biz.slice(4)}`, quote: '등록하면 준비' }, both: ['남음', '사라짐'], against: [] }) });
  return JSON.stringify({ job: input.job, positions: input.gaps.map((gap) => ({ gap: gap.id, stance: 'agree', option: pick.option?.(input, gap) ?? 'O1', reason: '근거' })), same: pick.same ?? [] });
};
const drive = (storm, parts, until, pick) => {
  for (let step = stormStep(storm, parts), count = 0; !until.includes(step); step = stormStep(storm, parts)) {
    assert.ok((count += 1) < 15, `stuck at ${step}`);
    for (const job of stormJobs(storm, parts, step, cards)) assert.deepEqual(recordStormReply(storm, parts, job, answer(job, pick)), [], job.name);
    if (step === 'discuss') joinSameGaps(storm);
  }
  return storm;
};
const NO_GAPS = { timeline: () => ({ gaps: [] }) };
const reader = (storm, parts, step, at = 0) => { const job = stormJobs(storm, parts, step, cards)[at]; return { job, say: (more) => recordStormReply(storm, parts, job, JSON.stringify({ ...JSON.parse(answer(job)), ...more })).join('\n') }; };

test('an open point is compared with what the user wants too', () => {
  const analysis = '# 토의\n\n## 사용자 의도\n\n| INT | 구분 | 내용 | 근거 |\n|---|---|---|---|\n| INT-01 | 목표 | 엔딩 조건에 닿으면 바로 끝난다 | r:1 |\n\n| 순서 | 자리 | 이번 작업 | 내용 | 근거 |\n|---|---|---|---|---|\n| 1 | 세션을 만든다 | 이번에 다루지 않음 | 그대로 둔다 | r:1 |\n| 2 | 마지막을 맞는다 | 바꾼다 | 뒷이야기 뒤 끝난다 | r:1 |\n';
  const { document } = activities(spec(), analysis);
  assert.match(document, /## What the user wants\n\n- INT-01 목표: 엔딩 조건에 닿으면 바로 끝난다\n- 마지막을 맞는다: 뒷이야기 뒤 끝난다$/);
});

test('activities are split as the stakeholders decided them, and what the rules leave open is asked before anything is built', () => {
  const analysis = '# 토의\n\n### ISS-07 실패 진단\n\n**결정**: O3 먼저 직접 전달한다.\n\n- 물은 것: 어떻게 진단할까요?\n- 의견: 합의\n';
  const parts = activities(spec(), analysis), storm = emptyStorm();
  assert.deepEqual(parts.map(({ id, name, rules }) => [id, name, rules]), [['BIZ-01', '업무 1', ['INV-01', 'AC-01']], ['BIZ-02', '업무 2', ['INV-02', 'AC-02']]]);
  const split = reader(storm, parts, stormStep(storm, parts)), flow = { biz: 'BIZ-01', name: '진단', starts: '실패함', ends: '원인이 정해짐', decisions: ['ISS-07'], rules: ['INV-01'], meets: ['INV-02', 'INV-01', 'INV-99'] };
  assert.deepEqual(split.job.input.decisions, [{ id: 'ISS-07', title: '실패 진단', decision: 'O3 먼저 직접 전달한다.', asked: '어떻게 진단할까요?' }]);
  assert.match(split.say({ flows: [{ ...flow, rules: [] }], without_flow: [] }), /BIZ-01: no flow has INV-01[\s\S]*BIZ-02 needs flows/);
  assert.match(split.say({ without_flow: [] }), /ISS-07: name the decision/);
  drive(storm, parts, ['find'], { split: () => ({ flows: [flow, { ...flow, biz: 'BIZ-02', name: '준비', decisions: [], rules: ['INV-02'] }], without_flow: [] }) });
  const find = stormJobs(storm, parts, 'find', cards);
  assert.deepEqual(storm.work['BIZ-01'].flows[0].meets, ['INV-02'], 'only rules of other activities');
  assert.equal(find.length, 8);
  assert.deepEqual([find[0].input.flows[0].name, find[0].input.decisions[0].id, find[0].input.other_flows], ['진단', 'ISS-07', ['BIZ-02: 준비']]);
  assert.ok(find.every((job) => !JSON.stringify(job.input).includes('found')), 'no role sees another role');
  const next = drive(emptyStorm(), parts, ['ask'], { option: (input, gap) => (gap.id === 'Q-02' && /TECH|FINANCE/.test(input.job) ? 'O2' : 'O1') });
  assert.deepEqual(next.activities, {}, 'nothing is built on an open point');
  assert.deepEqual(next.gaps.map((gap) => agreedOption(gap)?.id ?? null), ['O1', null]);
  const questions = stormQuestions(next, parts, 'run-1', '/x/event-storming.md');
  assert.deepEqual(questions.map((item) => item.question_id), ['run-1:1', 'run-1:2']);
  for (const question of questions) assert.deepEqual(questionContextProblems(question), []);
  assert.match(questions[1].options[1].consequence, /리드 개발자 동의: 근거/);
  assert.match(stormReview(next), /## 정해야 할 빈틈[\s\S]*Q-01[\s\S]*의견 일치[\s\S]*Q-02[\s\S]*의견이 갈림/);
});

test('agreed open points are one question, and two roles calling two points the same join them', () => {
  const parts = activities(spec());
  const agreed = drive(emptyStorm(), parts, ['ask']);
  assert.equal(stormQuestions(agreed, parts, 'r', 'd').length, 1);
  assert.deepEqual(questionContextProblems(stormQuestions(agreed, parts, 'r', 'd')[0]), []);
  for (const given of [{ option: 'O1' }, { rule: '규칙 O1' }]) {
    const amended = structuredClone(agreed);
    amended.gaps[0].positions['LENS-SECURITY'] = { stance: 'amend', option: 'O1', reason: '노출', amended: '규칙 O1, 비밀번호는 뺀다' };
    recordStormAnswers(amended, parts, { decisions: [{ gap: amended.gaps[0].id, source: 'r:1', ...given }] });
    assert.match(amended.gaps[0].decision.text, /^규칙 O1 \(보안 전문가: 규칙 O1, 비밀번호는 뺀다\)$/, 'what a role added and the user approved stays');
  }
  recordStormAnswers(agreed, parts, { individually: true });
  assert.equal(stormQuestions(agreed, parts, 'r', 'd').length, 2);
  const joined = drive(emptyStorm(), parts, ['ask'], { same: [['Q-02', 'Q-01']] });
  assert.equal(joined.gaps.length, 1);
  recordStormAnswers(joined, parts, { decisions: [{ gap: 'Q-01', option: 'O1', source: 'r:1' }] });
  assert.match(requirementsGap(joined), /BIZ-01, BIZ-02 \(INV-01, INV-02\): .* → 규칙 O1 \[사용자 답변 r:1\]/);
});

test('a point the requirements answer is not asked, and an option that changes a rule stays out of the common approval', () => {
  const parts = activities(`${spec()}\n## 요청 원문\n\n> 비밀 문구\n`), storm = drive(emptyStorm(), parts, ['check']), [job] = stormJobs(storm, parts, 'check', cards);
  assert.match(job.input.requirements, /AC-02 준비 완료[\s\S]*6\.1 범위/);
  assert.doesNotMatch(job.input.requirements, /비밀 문구/);
  const reply = (checked) => recordStormReply(storm, parts, job, JSON.stringify({ job: job.name, checked })).join('\n');
  assert.match(reply([{ gap: 'Q-01', verdict: 'answered', answered_by: [{ rule: 'INV-01', quote: '없는 말' }], answer: '준비' }]), /not in the requirements word for word[\s\S]*no verdict on Q-02/);
  assert.match(reply(['Q-01', 'Q-02'].map((gap) => ({ gap, verdict: 'open', against: [] }))), /Q-01 nearest names no rule[\s\S]*Q-02: both names two/);
  assert.equal(stormStep(storm, parts), 'check');
  const check = (gap) => (gap.id === 'Q-01' ? { gap: 'Q-01', verdict: 'answered', answered_by: [{ rule: 'INV-01', quote: '- 등록하면 준비' }], answer: '준비한다' } : { gap: gap.id, verdict: 'open', nearest: { rule: 'INV-02', quote: '등록하면 준비' }, both: ['남음', '사라짐'], against: [{ option: 'O1', rules: [{ rule: 'INV-02', quote: '등록하면 준비' }] }] });
  drive(storm, parts, ['ask'], { checked: check });
  assert.deepEqual(storm.gaps.map((gap) => gap.id), ['Q-02']);
  assert.match(stormReview(storm), /이미 답이 있어 묻지 않는 점[\s\S]*Q-01 \(BIZ-01\)[\s\S]*INV-01 "등록하면 준비"/);
  const other = structuredClone(storm);
  recordStormAnswers(other, parts, { decisions: [{ gap: 'Q-01', rule: '준비하지 않는다', source: 'r:1', refs: ['INV-01', 'AC-02'] }, { gap: 'Q-02', option: 'O1', source: 'r:1' }] });
  assert.match(requirementsGap(other), /BIZ-01, BIZ-02 \(INV-01, AC-02\): .* → 준비하지 않는다 \[사용자 답변 r:1\]/, 'a rule of another activity the answer names stays with it');
  const later = structuredClone(storm), answered = { decisions: [{ gap: 'Q-02', rule: 'x', source: 'r:1', refs: ['INV-99', 'INV-01'] }] };
  assert.deepEqual(recordStormAnswers(later, parts, answered), ['INV-99'], 'a rule the answer itself removed does not refuse the answer');
  assert.deepEqual(later.gaps[0].decision.reaches.map((item) => item.ref), ['INV-01']);
  later.gaps[0].decision.digest = 'before the requirements took it up';
  recordStormAnswers(later, parts, answered);
  assert.equal(later.gaps[0].decision.digest, 'before the requirements took it up', 'the same answer is not recorded a second time');
  storm.gaps.push({ ...structuredClone(storm.gaps[0]), id: 'Q-03', options: [option('O1'), option('O2')] }, { ...structuredClone(storm.gaps[0]), id: 'Q-04', options: [option('O1'), option('O2')] });
  const questions = stormQuestions(storm, parts, 'r', 'd');
  assert.equal(questions.length, 2);
  assert.match(questions[0].title, /Q-03, Q-04$/);
  assert.match(questions[1].options[0].consequence, /정해진 규칙이 바뀜: INV-02/);
});

test('decisions go to requirements first; then the work goes on, and a finished result takes up only the changed activity', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['ask']);
  recordStormAnswers(storm, parts, { decisions: [{ gap: 'Q-01', rule: '삭제를 받는다', source: 'r:1' }] });
  assert.equal(stormStep(storm, parts), 'ask');
  assert.throws(() => recordStormAnswers(storm, parts, { confirm: 'r:1' }), /open points/);
  storm.gaps[1].options[0].keeps = true;
  recordStormAnswers(storm, parts, { decisions: [{ gap: 'Q-02', option: 'O1', source: 'r:2' }] });
  assert.equal(stormStep(storm, parts), 'return');
  assert.doesNotMatch(requirementsGap(storm), /BIZ-02/, 'what the rules already say is not written again');
  const changed = activities(spec('\n- 준비 중 삭제 → 결과 버림'));
  assert.equal(stormStep(storm, changed), 'build', 'nothing found before is looked for again');
  const [build] = stormJobs(storm, changed, 'build', cards);
  assert.deepEqual([build.name, build.input.decided, build.input.own_rules, build.input.events.length], ['build-BIZ-01-1', [{ case: '준비1 중에 삭제', decision: '삭제를 받는다' }], ['INV-01'], 1]);
  const more = activities(spec('\n- 준비 중 삭제 → 결과 버림').replace('#### 완료 조건', '##### EX-01 중복 등록\n- 처리: 거절\n\n#### 완료 조건'));
  const again = structuredClone(storm);
  assert.equal(stormStep(again, more), 'split', 'a rule no flow has yet gets its flow');
  assert.match(reader(again, more, 'split').say({ flows: [{ biz: 'BIZ-01', name: '다른 이름', starts: 'a', ends: 'b', rules: ['INV-01', 'EX-01'] }] }), /keep the present flows by their names: 준비/);
  drive(again, more, ['build']);
  drive(storm, changed, ['confirm']);
  assert.deepEqual(questionContextProblems(stormQuestions(storm, changed, 'r', 'd')[0]), []);
  assert.match(JSON.stringify(stormQuestions(storm, changed, 'r', 'd')), /업무 2개, 흐름 2개: 이벤트 5개, 커맨드 4개, 정책 2개/);
  recordStormAnswers(storm, changed, { changes: [{ biz: 'BIZ-02', text: '이름을 바꾼다' }] });
  assert.equal(stormStep(storm, changed), 'update');
  assert.deepEqual(stormJobs(storm, changed, 'update', cards).map((job) => [job.name, job.input.changes.map((change) => change.text)]), [['update-BIZ-02', ['이름을 바꾼다']]]);
  assert.match(reader(storm, changed, 'update').say({ flows: [], untouched: [], done: [] }), /done misses C1 "이름을 바꾼다"/);
  assert.match(reader(storm, changed, 'update').say({ flows: [], done: [{ change: 'C1', at: ['이름을 정말로 바꾼다'] }] }), /stands in no command/, 'what is named has to be there');
  assert.equal(reader(structuredClone(storm), changed, 'update').say({ flows: [], untouched: [], done: [{ change: 'C1', at: ['등록한다'] }] }), '');
  drive(storm, changed, ['confirm']);
  recordStormAnswers(storm, changed, { confirm: 'r:3' });
  assert.equal(stormStep(storm, changed), 'done');
  storm.activities['BIZ-01'].method = 3;
  assert.equal(stormStep(storm, changed), 'split', 'a picture of an earlier method is made again');
});

test('a decision goes only to the flow whose rules it rests on, and what the user asked of the activity is done once when it is built', () => {
  const parts = activities(spec('').replace('#### 완료 조건', '##### EX-01 중복 등록\n- 처리: 거절\n\n#### 완료 조건')), storm = emptyStorm();
  const flow = { biz: 'BIZ-01', name: '준비', starts: '등록이 필요해짐', ends: '알림이 전달됨', decisions: [], rules: ['INV-01'] };
  drive(storm, parts, ['ask'], { split: () => ({ flows: [flow, { ...flow, name: '거절', rules: ['EX-01'] }, { ...flow, biz: 'BIZ-02', rules: ['INV-02'] }], without_flow: [] }) });
  recordStormAnswers(storm, parts, { decisions: storm.gaps.map((gap) => ({ gap: gap.id, option: 'O1', source: 'r:1' })), changes: [{ biz: 'BIZ-01', text: '이름을 바꾼다' }] });
  for (const gap of storm.gaps) gap.written = true;
  const jobs = stormJobs(storm, parts, 'build', cards).filter((job) => job.input.activity.id === 'BIZ-01');
  assert.deepEqual(jobs.map(({ input }) => [input.flow.name, input.decided.length, 'changes' in input]), [['준비', 1, false], ['거절', 0, false]]);
  assert.equal(storm.notes.length, 1);
});

test('a flow is sent back when nobody could walk it or a line of a rule is lost', () => {
  const parts = activities(spec('\n1. 미공개 정보 공개 금지')), storm = drive(emptyStorm(), parts, ['build'], NO_GAPS), { job, say } = reader(storm, parts, 'build'), [path] = paths(1, ['INV-01']), [first, policy, last] = path.steps;
  assert.match(job.input.activity.text, /- \[INV-01\.1\] 등록하면 준비\n1\. \[INV-01\.2\] 미공개 정보 공개 금지/);
  const steps = (...items) => say({ paths: [{ ...path, steps: items }] }), to = (step, next) => ({ ...step, events: step.events.map((item) => ({ ...item, next })) });
  assert.match(steps({ ...first, rules: ['INV-01.1'] }, last), /No step has INV-01\.2 "미공개 정보 공개 금지"/);
  assert.match(steps({ ...first, rules: ['INV-09'] }), /INV-09 is no key of a rule line/);
  storm.work['BIZ-01'].flows[0].meets = ['INV-02'];
  assert.doesNotMatch(steps({ ...first, rules: ['INV-01.1', 'INV-02.1'] }, last), /INV-02/, 'a rule of another activity the flow meets may be named');
  assert.match(steps(to(first, '끝'), last), /준비 2 is never reached/);
  assert.match(steps({ ...first, events: [first.events[0], { ...first.events[1], next: '끝' }] }, last), /ends before the last step/);
  assert.doesNotMatch(steps({ ...first, events: [first.events[0], { ...first.events[1], next: '돌아감' }], rules: ['INV-09'] }, last), /ends before/);
  assert.match(steps({ ...first, events: [first.events[0], { ...first.events[1], event: first.events[0].event }] }, last), /stands there twice/);
  assert.match(steps(to(first, '없는 흐름')), /"없는 흐름" is no path here/);
  assert.match(steps(to(first, '준비')), /leads back to the start of its own flow/);
  assert.match(steps(first, last, first), /gives the same command as 준비 1/);
  assert.match(steps({ ...first, events: first.events.map((item) => ({ ...item, when: '' })) }), /say in when/);
  assert.match(steps(first, { ...policy, rules: [] }, last), /a policy is a reaction the business decided/);
  assert.match(steps(first, policy), /the command the policy gives has to follow/);
  assert.match(steps(first, { hotspot: '모르는 점' }), /a hotspot is the case of a gap/);
  assert.match(say({ paths: [path, { name: '외딴 경로', steps: [last] }] }), /nothing leads to the path "외딴 경로"/);
  assert.match(say({ paths: [{ ...path, name: '다른 이름' }] }), /must be named "준비"/);
  assert.doesNotMatch(say({ gaps: [{ ...gapOf(1), refs: ['INV-01.2'] }], paths: [] }), /refs must name/, 'the key of a line names its rule');
  assert.match(say({ gaps: [{ ...gapOf(1), options: [option('O1'), option('O2', { effect: '효과 O1' })] }] }), /share an effect/);
  assert.match(recordStormReply(storm, parts, job, 'no json').join(), /"job": "build-BIZ-01-1"/);
  assert.equal(say({ paths: [{ ...path, steps: [{ ...first, rules: ['INV-01.1'], events: [first.events[0], { ...first.events[1], rules: ['INV-01.1'] }] }, { run: '알림', rules: ['INV-01.1'] }] }, { name: '알림', each: '받는 사람마다', steps: [to(last, 'BIZ-02: 준비')] }], left_out: [{ line: 'INV-01.2', why: '모든 단계에 걸리는 금지' }] }), '');
  drive(storm, parts, ['read'], NO_GAPS);
  const text = stormDocument(storm, parts);
  assert.match(text, /1\. \*\*커맨드\*\* 플레이어: 등록한다\n {3}- 볼 정보: 등록 자격\n {3}- 규칙 \[INV-01 준비 시작\]\(requirements\.md#inv-01-준비-시작\): 등록하면 준비\n2\. 이 중 하나가 일어난다\n {3}- \*\*이벤트\*\* 준비1이 끝남 — 자격이 있음 → 다음 번호\n {3}- \*\*이벤트\*\* 준비1이 거절됨 — 자격이 없음 → \*\*모두 중단\*\*\n {5}- 규칙 \[INV-01 준비 시작\]\(requirements\.md#inv-01-준비-시작\): 등록하면 준비\n3\. \*\*알림\*\* \(반복: 받는 사람마다\)\n/, 'in the order things happen, each with the rules it needs right below');
  assert.match(text, /1\. \*\*커맨드\*\* 알림 발송기: 알린다\n[\s\S]*2\. \*\*이벤트\*\* 알림이 전달됨 → \[BIZ-02: 준비\]\(#준비-1\)/);
  assert.match(text, /3\. \*\*알림\*\* \(반복: 받는 사람마다\)\n {3}- 규칙 \[INV-01 준비 시작\]/, 'going through another path may have rules of its own');
  assert.match(text, /### 단계에 붙지 않은 규칙\n\n- INV-01 준비 시작: 미공개 정보 공개 금지 \(모든 단계에 걸리는 금지\)/);
  // The board shows the same: every note once, the rule under the event it decides, the way to the flow that follows.
  storm.activities['BIZ-01'].flows[0].starts = '<img src=x>';
  const board = stormBoard(storm, parts), notes = (kind) => board.split(`class="note ${kind}"`).length - 1, steps_ = parts.flatMap((part) => storm.activities[part.id].flows).flatMap((flow) => flow.paths).flatMap((item) => item.steps);
  assert.deepEqual([notes('event'), notes('command'), notes('policy')], [steps_.flatMap((step) => step.events ?? []).length, steps_.filter((step) => step.command).length, steps_.filter((step) => step.policy).length]);
  assert.match(board, /준비1이 거절됨<small>자격이 없음<\/small><\/div><div class="rules"><button class="rule" data-rule="INV-01"/);
  const [, next] = board.match(/href="#(f\d+)"><small>이어지는 곳<\/small>BIZ-02: 준비/);
  assert.match(board, new RegExp(`<h2>BIZ-02[^]*id="${next}"><h3>준비`));
  assert.ok(!board.includes('<img') && /단계에 붙지 않은 규칙/.test(board));
});

test('the roles read the whole once, and each flow is put right once', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['read'], NO_GAPS), point = { flow: '준비', where: '등록', problem: '권한 확인이 없음', should: '권한을 먼저 확인한다' };
  assert.equal(stormJobs(storm, parts, 'read', cards).length, 8);
  assert.match(reader(storm, parts, 'read').say({ stance: 'reject', points: [] }), /amend and reject need points/);
  assert.match(reader(storm, parts, 'read').say({ stance: 'amend', points: [{ ...point, flow: '없음' }] }), /flow, one of 준비/);
  drive(storm, parts, ['amend'], { read: (input) => (input.activity.id === 'BIZ-01' && /SECURITY|TECH/.test(input.job) ? { stance: 'amend', points: [{ ...point, problem: `${point.problem} ${input.job}` }] } : {}) });
  const jobs = stormJobs(storm, parts, 'amend', cards), { job, say } = reader(storm, parts, 'amend');
  assert.deepEqual([jobs.map((item) => item.name), job.input.points.map((item) => [item.id, item.by])], [['amend-BIZ-01-1'], [['P1', '리드 개발자'], ['P2', '보안 전문가']]]);
  assert.match(say({ answers: [] }), /answers misses P1/);
  const [first, ...rest] = job.input.present.paths[0].steps, other = { ...first, events: [first.events[0], { ...first.events[1], event: '자격이 없어 거절됨' }] }, both = [{ point: 'P1', done: true, answer: '넣었다' }, { point: 'P2', done: false, answer: 'INV-01이 막는다' }];
  assert.match(say({ paths: [{ name: '준비', each: '', steps: [other, ...rest] }], answers: both }), /These events are gone: "준비1이 거절됨"/, 'nothing goes away unnoticed');
  assert.match(say({ paths: [{ name: '준비', each: '', steps: [other, ...rest] }], dropped: [{ event: '준비1이 거절됨', point: 'P2' }], answers: both }), /These events are gone/, 'a point that was not done asks for nothing');
  assert.match(say({ paths: [], answers: both }), /edits, paths and removed are empty/);
  assert.equal(say({ answers: [{ point: 'P1', done: true, answer: '넣었다' }, { point: 'P2', done: false, answer: 'INV-01이 막는다' }] }), '');
  assert.equal(stormStep(storm, parts), 'confirm', 'no second round');
  assert.match(JSON.stringify(stormQuestions(storm, parts, 'r', 'd')), /따르지 않은 지적 \(BIZ-01\) 보안 전문가: 권한 확인이 없음 [^"]*→ INV-01이 막는다/);
  assert.match(stormReview(storm), /## 역할이 지적했지만 따르지 않은 점\n\n- BIZ-01 준비, 보안 전문가/);
  const many = structuredClone(storm), [objected] = many.activities['BIZ-01'].flows;
  for (const count of [2, 3, 16]) {
    objected.refused = Array.from({ length: count }, () => ({ ...objected.refused[0], problem: '권한 확인이 없음 '.repeat(20) }));
    const [asked] = stormQuestions(many, parts, 'r', 'd');
    assert.deepEqual(questionContextProblems(asked), [], `${count} objections`);
    assert.equal(/더 있습니다/.test(asked.context.settled_rules.at(-1)), count > 2);
  }
});

test('a flow is put right by the steps that change, and everything else stays', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['read'], NO_GAPS), point = { flow: '준비', where: '등록', problem: '권한 확인이 없음', should: '권한을 먼저 확인한다' };
  drive(storm, parts, ['amend'], { read: (input) => (/BIZ-01/.test(input.job) && /TECH/.test(input.job) ? { stance: 'amend', points: [point] } : {}) });
  const { job, say } = reader(storm, parts, 'amend'), [path] = job.input.present.paths, before = structuredClone(storm.activities['BIZ-01'].flows[0].paths[0].steps), answers = [{ point: 'P1', done: true, answer: '넣었다' }], check = command('권한을 확인한다', [['권한이 확인됨']]);
  assert.deepEqual(path.steps.map((step) => step.no), path.steps.map((step, at) => at + 1));
  const edit = (more) => ({ paths: [], answers, edits: [{ path: '준비', from: 1, remove: 0, steps: [check], ...more }] });
  assert.match(say(edit({ path: '없음' })), /"없음" is no present path/);
  assert.match(say(edit({ from: 9 })), /does not fit its \d steps/);
  assert.match(say({ ...edit({ remove: 2 }), edits: [...edit({ remove: 2 }).edits, ...edit({ from: 2 }).edits] }), /does not fit/, 'edits over each other');
  assert.match(say({ ...edit(), paths: [path] }), /stands in paths and in edits/);
  assert.match(say(edit({ remove: 1 })), /These events are gone: "준비1이 끝남"/);
  storm.gaps.push({ ...gapOf(1), id: 'Q-77', biz: 'BIZ-01', kind: 'design' });
  storm.activities['BIZ-01'].flows[0].paths[0].steps.push({ hotspot: gapOf(1).case }); before.push({ hotspot: gapOf(1).case });
  assert.equal(say(edit()), '', 'what stays for the design may stand in a step that nobody touches');
  const after = storm.activities['BIZ-01'].flows[0].paths[0].steps;
  assert.equal(after[0].command, '권한을 확인한다');
  assert.deepEqual(after.slice(1), before, 'word for word');
  assert.doesNotMatch(JSON.stringify(after), /"no":/);
});

test('what several roles read alike stands before what only one gets', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['find'], NO_GAPS), alike = (step, own) => {
    const jobs = stormJobs(storm, parts, step, cards), [one, other] = jobs.filter((job) => /BIZ-01/.test(job.name)).map((job) => JSON.stringify(job.input));
    assert.equal(one.split(own)[0], other.split(own)[0], step);
    assert.deepEqual(jobs.slice(0, 2).map((job) => job.input.role), [jobs[0].input.role, jobs[0].input.role], 'one role goes first');
  };
  alike('find', '"job"'); drive(storm, parts, ['read'], NO_GAPS); alike('read', '"job"');
});

test('a hotspot found while building is asked, and the flow goes on once it is settled', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['build'], NO_GAPS), [path] = paths(1);
  assert.equal(reader(storm, parts, 'build').say({ paths: [{ ...path, steps: [path.steps[0], { hotspot: gapOf(1).case }] }], gaps: [gapOf(1)] }), '');
  drive(storm, parts, ['ask'], NO_GAPS);
  assert.match(stormDocument(storm, parts), /\*\*핫스팟\*\* 준비1 중에 삭제/);
  assert.match(stormBoard(storm, parts), /<div class="note hot">준비1 중에 삭제/);
  const kept = structuredClone(storm), decide = { decisions: [{ gap: 'Q-01', option: 'O1', source: 'r:1' }] };
  recordStormAnswers(storm, parts, decide);
  assert.equal(stormStep(storm, parts), 'return');
  const changed = activities(spec('\n- 준비 중 삭제 → 결과 버림')), update = reader(storm, changed, stormStep(storm, changed));
  assert.match(update.say({}), /a hotspot is the case of a gap/);
  assert.equal(update.say({ flows: [{ ...update.job.input.present[0], paths: paths(1, ['INV-01']) }] }), '');
  assert.equal(stormStep(drive(storm, changed, ['confirm']), changed), 'confirm', 'the roles read the changed rules with the whole');
  kept.gaps[0].options[0].keeps = true;
  recordStormAnswers(kept, parts, decide);
  drive(kept, parts, ['amend']);
  const { job, say } = reader(kept, parts, 'amend');
  assert.deepEqual(job.input.points, [{ id: 'P1', by: '정해진 점', where: gapOf(1).case, problem: '핫스팟의 답이 정해졌다', should: '규칙 O1' }]);
  assert.equal(say({ paths: paths(1) }), '');
  assert.equal(stormStep(kept, parts), 'confirm');
});

test('a changed activity is told what changed, and every new line has to reach a step', () => {
  const storm = drive(emptyStorm(), activities(spec()), ['confirm'], NO_GAPS), changed = activities(spec('\n- 룰북 변경 시 결과 초기화'));
  assert.equal(stormStep(storm, changed), 'update');
  const { job, say } = reader(storm, changed, 'update');
  assert.deepEqual([job.input.without_step, job.input.changed.map((item) => [item.rule, item.before.includes('초기화'), item.now.includes('초기화')])], [['INV-01.2'], [['INV-01', false, true]]]);
  assert.match(say({ flows: [] }), /INV-01 changed: return the flow it changes/);
  assert.match(say({ flows: job.input.present }), /No step has INV-01\.2 "룰북 변경 시 결과 초기화"/);
  assert.equal(say({ flows: [], untouched: [{ rule: 'INV-01', why: '표시만 바뀜' }] }), '');
  assert.match(stormReview(storm), /바뀌었지만 흐름에 넣지 않은 규칙[\s\S]*INV-01: 표시만 바뀜/);
});

test('an activity that joins a finished result adds to the flows that are there, and is looked at together with what changed', () => {
  const storm = drive(emptyStorm(), activities(spec()), ['confirm'], NO_GAPS);
  recordStormAnswers(storm, activities(spec()), { confirm: 'r:1' });
  const joined = activities(spec().replace('## 6. 공통', `${biz(3)}## 6. 공통`), '# 토의\n\n### ISS-07 이어가기\n\n**결정**: O1 이어서 한다.\n');
  assert.equal(stormStep(storm, joined), 'split');
  const { job, say } = reader(storm, joined, 'split'), own = { biz: 'BIZ-03', name: '준비', starts: '끝남', ends: '이어짐', decisions: [], rules: ['INV-03'] }, into = { flow: 'BIZ-01: 준비', what: '이어서 준비한다', decisions: ['ISS-07'], rules: ['INV-03'] };
  assert.deepEqual(job.input.other_flows[0], 'BIZ-01: 준비 (등록이 필요해짐 ~ 알림이 전달됨)');
  assert.match(say({ flows: [own, { ...own, name: '다시 준비', rules: ['AC-03'] }], into: [into], without_flow: [] }), /"다시 준비" has no rule of its own/);
  assert.match(say({ flows: [own], into: [{ ...into, flow: 'BIZ-01: 없음' }], without_flow: [] }), /into: "BIZ-01: 없음" needs what, and flow as one of other_flows/);
  assert.equal(say({ flows: [own], into: [{ ...into, flow: job.input.other_flows[0], rules: ['INV-01'] }], without_flow: [] }), '', 'with its brackets, and for a rule of another activity');
  assert.equal(stormStep(storm, joined), 'timeline', 'the roles write no notes of their own for it');
  assert.deepEqual(stormJobs(storm, joined, 'timeline', cards)[0].input.told_elsewhere.map((item) => item.flow), ['BIZ-01: 준비']);
  drive(storm, joined, ['update'], NO_GAPS);
  assert.deepEqual(stormJobs(storm, joined, 'update', cards).map((item) => [item.name, item.input.changes.map((change) => change.text)]), [['update-BIZ-01', ['준비: 이어서 준비한다 (BIZ-03)']]]);
  assert.deepEqual(stormJobs(storm, joined, 'update', cards)[0].input.decisions.map((item) => item.id), ['ISS-07'], 'what is decided is not asked again');
  drive(storm, joined, ['probe'], NO_GAPS);
  const jobs = stormJobs(storm, joined, 'probe', cards);
  assert.deepEqual([jobs.length, jobs[0].input.pictures.map((item) => item.biz), jobs[0].input.decisions.map((item) => item.id)], [4, ['BIZ-01', 'BIZ-03'], ['ISS-07']]);
  const point = { biz: 'BIZ-01', flow: '준비', where: '알린다', problem: '끝나지 않음', should: '끝낸다' };
  assert.match(reader(storm, joined, 'probe').say({ stance: 'amend', points: [{ ...point, biz: 'BIZ-02' }] }), /each of points needs/);
  assert.equal(reader(structuredClone(storm), joined, 'probe').say({ stance: 'amend', points: [{ ...point, flow: 'BIZ-01: 준비' }] }), '');
  drive(storm, joined, ['amend'], { probe: (input) => (/TECH/.test(input.job) ? { stance: 'amend', points: [point] } : {}) });
  assert.deepEqual(stormJobs(storm, joined, 'amend', cards).map((item) => [item.name, item.input.points[0].problem]), [['amend-BIZ-01-1', '끝나지 않음']]);
  drive(storm, joined, ['confirm']);
});

test('what the user asks for is written without losing what nobody spoke of, and compared once with what came of it', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['confirm'], NO_GAPS), entry = storm.activities['BIZ-01'];
  entry.flows.push({ ...structuredClone(entry.flows[0]), name: '실험', paths: [{ name: '실험', each: '', steps: [command('실험한다', [['실험이 끝남']]), { run: '준비' }] }] });
  recordStormAnswers(storm, parts, { changes: [{ biz: 'BIZ-01', text: '준비와 실험: 한도는 기다리지 않는다' }] });
  const { job, say } = reader(storm, parts, 'update'), [ready, trial] = job.input.present, limit = { name: '한도 입력', each: '', steps: [command('한도를 넣는다', [['한도가 입력됨']], { actor: '관리자' })] };
  assert.match(say({ flows: [{ name: '준비', paths: [limit] }] }), /nothing leads to the path "한도 입력"[^|]*say in opens when its actor begins it unasked/);
  const opened = { name: '준비', paths: [{ ...limit, opens: '관리자가 한도를 정하기로 함' }] };
  assert.match(say({ flows: [opened, { name: trial.name, edits: [{ path: '실험', from: 1, remove: 2, steps: [command('해 본다', [['해 봄']])] }] }] }), /Gone without a word: 실험: "실험이 끝남"; 실험: "준비"/);
  assert.equal(say({ flows: [opened, { name: trial.name, edits: [{ path: '실험', from: 2, remove: 1, steps: [] }] }], dropped: [{ what: '준비', why: '기다리지 않는다' }] }), '', ready.name);
  assert.match(stormDocument(storm, parts), /#### 한도 입력\n\n- 시작: 관리자가 한도를 정하기로 함/);
  assert.equal(stormStep(storm, parts), 'recheck');
  const jobs = stormJobs(storm, parts, 'recheck', cards), look = (points, fixes = []) => recordStormReply(storm, parts, jobs[0], JSON.stringify({ job: 'recheck-flows', points, fixes })).join('\n');
  assert.equal(jobs.length, 1);
  assert.deepEqual([jobs[0].input.asked, jobs[0].input.dropped], [[{ biz: 'BIZ-01', text: '준비와 실험: 한도는 기다리지 않는다', at: ['등록한다'] }], [{ biz: 'BIZ-01', what: '준비', why: '기다리지 않는다' }]]);
  assert.match(jobs[0].input.pictures[0].picture, /# 한도 입력 \(begins: 관리자가/);
  assert.match(look([{ flow: '없음', problem: 'a', should: 'b' }]), /each of points needs biz/);
  const point = { flow: '실험', problem: '준비를 안 거침', should: '거친다' }, put = (steps) => [{ biz: 'BIZ-01', flows: [{ name: '실험', edits: [{ path: '실험', from: 2, remove: 0, steps }] }] }];
  const before = structuredClone(storm);
  assert.match(look([point], put([{ run: '없는 길' }])), /is no path here/);
  assert.match(look([], put([{ run: '준비' }])), /each for an activity one of points names/);
  assert.deepEqual(storm, before, 'an answer that is sent back changes nothing');
  assert.equal(look([point], put([{ run: '준비' }])), '');
  assert.deepEqual(storm.activities['BIZ-01'].flows.at(-1).paths[0].steps.map((step) => step.run ?? step.command), ['실험한다', '준비']);
  // What the reader put right is read by a fresh one, and only that.
  assert.equal(stormStep(storm, parts), 'recheck');
  const again = stormJobs(storm, parts, 'recheck', cards)[0].input;
  assert.deepEqual([again.asked.map((item) => item.text), again.pictures.length], [['실험: 준비를 안 거침 → 거친다'], 1]);
  // It comes to an end, and what nobody read after the last change is said when the user confirms.
  const gone = structuredClone(storm), replaced = put([{ run: '준비' }]); Object.assign(replaced[0].flows[0].edits[0], { from: 1, remove: 1, steps: [command('해 본다', [['해 봄']])] });
  assert.deepEqual(recordStormReply(gone, parts, jobs[0], JSON.stringify({ job: 'recheck-flows', points: [point], fixes: replaced })), []);
  assert.deepEqual(gone.dropped, [{ biz: 'BIZ-01', what: '실험이 끝남', why: '실험: 준비를 안 거침 → 거친다' }], 'the next reader sees what went away');
  const same = put([{ policy: '다시 청할 때마다 이어 간다', rules: [] }, { run: '준비' }]), third = structuredClone(storm);
  assert.match(look([point], same), /Name the lines that say so/);
  assert.equal(look([point], put([{ run: '준비' }])), '');
  assert.equal(stormStep(storm, parts), 'recheck');
  assert.equal(look([point], put([{ run: '준비' }])), '');
  assert.equal(stormStep(storm, parts), 'confirm');
  assert.match(JSON.stringify(stormQuestions(storm, parts, 'x', 'd.md')), /다시 확인하지 않은 흐름: BIZ-01 실험/);
  // What a reader cannot put right goes to the writer.
  assert.equal(recordStormReply(third, parts, jobs[0], JSON.stringify({ job: 'recheck-flows', points: [point] })).join(), '');
  assert.deepEqual(stormJobs(third, parts, stormStep(third, parts), cards).map((item) => [item.name, item.input.changes.map((change) => change.text)]), [['update-BIZ-01', ['실험: 준비를 안 거침 → 거친다']]]);
  // A reaction the user asked for needs no rule line, and a path left early counts as stopped.
  const resume = { name: '재개', each: '', steps: [{ policy: '다시 청할 때마다 이어 간다', rules: [] }, command('이어 간다', [['이어짐', '끝'], ['못 이음', '끝']].map(([event, next]) => [event, next]), {}), { run: '준비' }] };
  for (const item of resume.steps[1].events) Object.assign(item, { next: item.event === '못 이음' ? '끝' : '', when: item.event });
  assert.equal(reader(third, parts, 'update').say({ flows: [{ name: '실험', paths: [resume] }], done: [{ change: 'C1', at: ['다시 청할 때마다 이어 간다'] }] }), '');
  assert.deepEqual(third.activities['BIZ-01'].flows.at(-1).paths.at(-1).steps[1].events.map((item) => item.next), ['', '중단']);
  assert.equal(stormStep(third, parts), 'recheck');
});

test('what reaches an activity while it is being written is still done', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['confirm'], NO_GAPS);
  recordStormAnswers(storm, parts, { changes: [{ biz: 'BIZ-01', text: '준비: 먼저 묻는다' }] });
  const [job] = stormJobs(storm, parts, 'update', cards);
  storm.notes.push({ biz: 'BIZ-01', text: '준비: 나중에 온 것' });
  assert.deepEqual(recordStormReply(storm, parts, job, answer(job)), []);
  assert.deepEqual([storm.notes.map((note) => note.text), stormStep(storm, parts)], [['준비: 나중에 온 것'], 'update']);
});

test('what a point changes in another activity reaches that activity', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['amend'], { ...NO_GAPS, read: (input) => (input.activity.id === 'BIZ-01' && /TECH/.test(input.job) ? { stance: 'amend', points: [{ flow: '준비', where: '알린다', problem: '끝나지 않음', should: '끝낸다' }] } : {}) });
  assert.equal(reader(storm, parts, 'amend').say({ answers: [{ point: 'P1', done: true, answer: '끝냈다', other: 'BIZ-02: 준비 는 그 뒤에 시작하지 않는다' }] }), '');
  assert.deepEqual(storm.notes, [{ biz: 'BIZ-02', text: 'BIZ-02: 준비 는 그 뒤에 시작하지 않는다 (BIZ-01 준비: 끝낸다)' }]);
  assert.equal(stormStep(storm, parts), 'update');
});

test('a flow that tells our own work, or what another flow tells, can be taken out', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['confirm'], NO_GAPS), entry = storm.activities['BIZ-01'];
  entry.flows.push({ ...structuredClone(entry.flows[0]), name: '모델 작성' });
  recordStormAnswers(storm, parts, { changes: [{ biz: 'BIZ-01', text: '모델 작성 흐름을 뺀다' }] });
  const { job, say } = reader(storm, parts, 'update');
  assert.deepEqual([job.input.present.map((flow) => flow.name), job.input.unchanged.map((flow) => flow.name)], [['모델 작성'], ['준비']], 'only what the wish speaks of comes whole');
  assert.match(say({ flows: [], gone: [{ flow: '없음', why: '업무가 아님' }] }), /gone: each names a present flow/);
  assert.match(say({ flows: [], gone: [{ flow: '모델 작성', why: '겹침' }] }), /into must be a list/);
  assert.match(say({ flows: [], gone: [{ flow: '모델 작성', why: '겹침', into: [{ flow: 'BIZ-02: 없음', what: '보여 준다' }] }] }), /into needs what, and flow/);
  const handed = structuredClone(storm);
  assert.equal(reader(handed, parts, 'update').say({ flows: [], gone: [{ flow: '모델 작성', why: '겹침', into: [{ flow: 'BIZ-02: 준비', what: ['준비된 경로를 쓴다', '안 맞으면 다시 이끈다'] }] }] }), '');
  assert.deepEqual([handed.notes, stormStep(handed, parts)], [['준비된 경로를 쓴다', '안 맞으면 다시 이끈다'].map((what) => ({ biz: 'BIZ-02', text: `준비: ${what} (BIZ-01 모델 작성)` })), 'update'], 'what the flow told reaches the one that tells it now');
  assert.equal(say({ flows: [], gone: [{ flow: '모델 작성', why: '업무가 아님', into: [] }] }), '');
  assert.deepEqual(storm.activities['BIZ-01'].flows.map((flow) => flow.name), ['준비']);
});

test('a change that only writes down the answers of the user is not looked at by the roles again', () => {
  const start = () => { const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['ask']); recordStormAnswers(storm, parts, { decisions: ['Q-01', 'Q-02'].map((gap) => ({ gap, rule: '결과를 버린다', source: 'r:1' })) }); return storm; };
  const first = activities(spec('\n- 준비 중 삭제 → 결과 버림').replace('등록하면 준비\n\n#### 완료 조건\n\n##### AC-02', '등록하면 준비\n- 삭제 → 결과 버림\n\n#### 완료 조건\n\n##### AC-02'));
  const storm = drive(start(), first, ['confirm']);
  const gap = { case: '버린 뒤 다시 등록', problem: '정해지지 않음', kind: 'missing', refs: ['INV-01'], raised_by: ['LENS-TECH'], options: [option('O1'), option('O2')] };
  storm.gaps.push({ ...gap, id: 'Q-09', biz: 'BIZ-01', positions: {}, decision: null });
  recordStormAnswers(storm, first, { decisions: [{ gap: 'Q-09', rule: '다시 준비한다', source: 'r:2' }] });
  const next = activities(spec('\n- 준비 중 삭제 → 결과 버림\n- 다시 등록 → 다시 준비').replace('등록하면 준비\n\n#### 완료 조건\n\n##### AC-02', '등록하면 준비\n- 삭제 → 결과 버림\n\n#### 완료 조건\n\n##### AC-02'));
  assert.equal(stormStep(storm, next), 'update');
  const written = structuredClone(storm), more = structuredClone(storm);
  assert.match(reader(written, next, 'update').say({ beyond: undefined }), /beyond must be a list/);
  assert.match(reader(written, next, 'update').say({ beyond: ['INV-02'] }), /INV-02 is no rule of changed/);
  assert.equal(reader(written, next, 'update').say({ beyond: [] }), '');
  assert.equal(stormStep(written, next), 'confirm');
  assert.equal(reader(more, next, 'update').say({ beyond: ['INV-01'] }), '');
  drive(more, next, ['probe', 'confirm']);
  assert.equal(stormStep(more, next), 'probe', 'what the user did not decide is looked at');
});

test('the roles look once at rules that changed, and an answered point stays while its words do', () => {
  const parts = activities(spec()), check = (gap) => (/중에 삭제/.test(gap.case) ? { gap: gap.id, verdict: 'answered', answered_by: [{ rule: `INV-${gap.biz.slice(4)}`, quote: '등록하면 준비' }], answer: '준비한다' } : undefined);
  const storm = drive(emptyStorm(), parts, ['confirm'], { checked: check });
  recordStormAnswers(storm, parts, { confirm: 'r:1' });
  const changed = activities(spec('\n- 준비 중 삭제 → 결과 버림'));
  drive(storm, changed, ['probe']);
  assert.deepEqual(storm.answered.map((gap) => gap.id), ['Q-01', 'Q-02'], 'the quoted words are still there');
  const jobs = stormJobs(storm, changed, 'probe', cards);
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs[0].input.changed.map(({ biz, rule }) => [biz, rule]), [['BIZ-01', 'INV-01']]);
  assert.match(jobs[0].input.changed[0].now, /결과 버림/);
  assert.deepEqual(jobs[0].input.changed[0].before, [], 'only the lines that are gone');
  assert.deepEqual(jobs[0].input.activities.map((item) => item.id), ['BIZ-01']);
  assert.deepEqual(jobs[0].input.other_flows, ['BIZ-02: 준비 (등록이 필요해짐 ~ 알림이 전달됨)'], 'what did not change is a line');
  assert.match(jobs[0].input.pictures[0].picture, /등록한다/);
  const gap = { case: '버린 뒤 다시 등록', problem: '정해지지 않음', kind: 'missing', refs: ['INV-01'], options: [option('O1'), option('O2')] };
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, points: [], gaps: [{ ...gap, refs: ['INV-02'] }] })).join(), /of the activities given/);
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, points: [], gaps: [gap, gap, gap] })).join(), /at most 2/);
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, points: [], gaps: [], outdated: ['Q-99'] })).join(), /Q-99 is no id of answered/);
  assert.deepEqual(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, points: [], gaps: [], outdated: ['Q-02'] })), []);
  drive(storm, changed, ['ask'], { probe: (input) => ({ gaps: /TECH/.test(input.job) ? [gap] : [] }) });
  assert.deepEqual(storm.answered.map((item) => item.id), ['Q-01'], 'an answer the change made untrue is taken back');
  assert.deepEqual(storm.gaps.map((item) => [item.id, item.biz, item.raised_by]), [['Q-03', 'BIZ-01', ['LENS-TECH']]]);
  recordStormAnswers(storm, changed, { decisions: [{ gap: 'Q-03', option: 'O1', source: 'r:2' }] });
  storm.gaps[0].written = true;
  assert.equal(stormStep(storm, changed), 'confirm', 'looked at once');
  for (const item of Object.values(storm.activities)) delete item.read;
  assert.equal(stormStep(storm, changed), 'probe', 'a state without the read text falls back to the rules of the decisions');
  assert.deepEqual(stormJobs(storm, changed, 'probe', cards)[0].input.changed.map((item) => item.rule), ['INV-01']);
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
function workspace() {
  const primary = mkdtempSync(join(tmpdir(), 'storm-')), root = join(primary, 'linked');
  git(primary, 'init', '-q'); git(primary, 'commit', '-qm', 'a', '--allow-empty'); git(primary, 'worktree', 'add', '-qb', 'feature/x', root);
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  put('.io/worktree.json', JSON.stringify({ plan_set_id: 'p1' })); put('docs/specs/p1/requirements.md', spec());
  put('.harness/internal-skills/event-storming/GUIDE.md', 'x'); mkdirSync(join(root, '.io/runtime/executions/e1'), { recursive: true });
  return { root, put };
}
const script = join(process.cwd(), '.harness/scripts/harness-event-storming.mjs');

test('the command starts the roles through the worker when no runner exists, takes their answers and goes on to the questions', () => {
  const { root, put } = workspace();
  const run = (...args) => { const done = spawnSync(process.execPath, [script, ...args, '--execution-id', 'e1'], { cwd: root, encoding: 'utf8' }); assert.equal(done.status, 0, done.stderr); return JSON.parse(done.stdout); };
  const lines = [];
  let result = run('run');
  for (let round = 0; result.start; round += 1) {
    assert.ok(round < 12);
    for (const { input } of result.start) lines.push(JSON.stringify({ event: 'SubagentStop', agent_type: 'stakeholder_persona', result: answer({ input: JSON.parse(readFileSync(input, 'utf8')) }) }));
    put('.io/runtime/executions/e1/subagents.jsonl', `${lines.join('\n')}\n`);
    result = run('run');
    while (/^run again/.test(result.next)) result = run('run');
  }
  assert.equal(result.step, 'ask');
  assert.equal(JSON.parse(readFileSync(join(root, '.io/runtime/executions/e1/issue-questions.json'), 'utf8')).length, 1);
  assert.ok(existsSync(result.document) && existsSync(result.board));
  assert.ok(existsSync(JSON.parse(execFileSync(process.execPath, [script, 'board', '--out', join(root, 'out/wall.html')], { cwd: root, encoding: 'utf8' })).board));
  put('answers.json', JSON.stringify({ decisions: [{ gap: 'Q-01', option: 'O1', source: 'e1:1' }, { gap: 'Q-02', option: 'O2', source: 'e1:1' }] }));
  const state = join(root, '.io/runtime/stakeholders/p1/event-storming/storm.json'), before = readFileSync(state, 'utf8'), known = JSON.parse(before);
  known.answered = [{ id: 'Q-02', biz: 'BIZ-02', case: '삭제', text: '남는다', by: [{ rule: 'INV-02', quote: '등록하면 준비' }] }]; known.gaps = known.gaps.filter((gap) => gap.id !== 'Q-02');
  writeFileSync(state, JSON.stringify(known)); put('said.json', JSON.stringify({ decisions: [{ gap: 'Q-02', rule: '사라진다' }] }));
  run('answer', '--input', 'said.json');
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).gaps.find((gap) => gap.id === 'Q-02').decision.source, 'e1', 'words nobody asked for need no question id');
  writeFileSync(state, before);
  const back = run('answer', '--input', 'answers.json');
  assert.equal(back.step, 'return');
  assert.equal(back.gap, decidedGaps(root, 'p1'));
  assert.ok(!existsSync(join(root, '.io/runtime/executions/e1/issue-questions.json')));
  const brief = revisionBrief({ root, planSetId: 'p1', request: back.gap, decided: true });
  assert.match(brief, /Decisions of the user to write down[\s\S]*규칙 O2[\s\S]*### BIZ-01[\s\S]*### BIZ-02/, 'every named activity, although they are more than half');
  const early = spawnSync(process.execPath, [script, 'write', '--document', join(root, 'docs/specs/p1/event-storming.md'), '--execution-id', 'e1'], { cwd: root, encoding: 'utf8' });
  assert.match(early.stderr, /has not confirmed/);
});

test('tactical design starts with event storming until it is confirmed, except to revise or repair an existing design', async () => {
  const { root, put } = workspace();
  const first = (context, stageId = 'tactical-design') => eventStormingFirst({ root, planSetId: 'p1', stageId, context });
  assert.equal(first(), true);
  assert.equal(first({}, 'interface'), false);
  assert.equal(first({ user_revision: true }), true, 'nothing is designed yet');
  const input = { skill: 'tactical-design', context: { plan_set_id: 'p1', event_storming: true } };
  const verdict = await evaluateTacticalDesignGate({ root, input, envelope: { status: 'completed', code: 'OK', result: {} } });
  assert.deepEqual([verdict.ok, verdict.errors[0].code], [false, 'EVENT_STORMING_OPEN']);
  put('docs/specs/p1/tactical-design.md', '# 설계\n');
  assert.equal(first({ user_revision: true }), false);
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['ask']);
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify(storm));
  assert.equal(first({ user_revision: true }), true, 'the result still waits for the user, so the words are about it');
  const kept = { ...drive(emptyStorm(), activities(spec()), ['confirm'], NO_GAPS), confirmed_by: 'r:1' }, before = readFileSync(join(root, 'docs/specs/p1/requirements.md'), 'utf8');
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify(kept));
  assert.equal(first({ user_revision: true }), false, 'nothing changed under it');
  assert.equal(first({ reopen: { reason: 'dependency_gap' } }), false);
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify({ ...kept, activities: Object.fromEntries(Object.entries(kept.activities).slice(1)) }));
  assert.equal(first({ user_revision: true }), true, 'an activity the confirmed result does not know');
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify(kept));
  put('docs/specs/p1/requirements.md', spec('\n- 룰북 변경 시 결과 초기화'));
  assert.equal(first({ user_revision: true }), true, 'the rules changed under the confirmed result');
  put('docs/specs/p1/requirements.md', before);
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify({ ...storm, confirmed_by: 'r:1' }));
  assert.equal(first({ reopen: { reason: 'upstream_changed' } }), true);
  put('docs/specs/p1/requirements.md', '# 요구사항\n\n옛 형식\n');
  assert.equal(first(), false);
});

test('two flows that lead into each other never end, and are sent back', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['read'], NO_GAPS), entry = storm.activities['BIZ-01'], [flow] = entry.flows;
  entry.flows.push({ ...flow, name: '제한', paths: [{ name: '제한', each: '', steps: [{ run: '준비' }] }], left_out: [] });
  for (const role of Object.keys(cards)) entry.positions = { ...entry.positions, [role]: { stance: role === 'LENS-TECH' ? 'amend' : 'agree', points: role === 'LENS-TECH' ? [{ flow: '준비', where: '등록', problem: '제한 확인이 없음', should: '확인한다' }] : [] } };
  flow.paths[0].steps.push({ run: '제한' });
  assert.deepEqual(stormJobs(storm, parts, 'amend', cards).find((item) => item.name.startsWith('amend-BIZ-01')).input.flows.find((item) => item.name === '제한').does, [], 'the commands of a flow it runs');
  flow.paths[0].steps.pop();
  const job = stormJobs(storm, parts, 'amend', cards).find((item) => item.name.startsWith('amend-BIZ-01')), [first] = job.input.present.paths;
  const problems = recordStormReply(storm, parts, job, JSON.stringify({ job: job.input.job, paths: [{ ...first, steps: [...first.steps, { run: '제한' }] }], left_out: [], gaps: [], answers: [{ point: 'P1', done: true, answer: '넣었다' }] }));
  assert.match(problems.join('\n'), /Never comes to an end: "준비" → "제한" → "준비"/);
  assert.deepEqual(recordStormReply(storm, parts, job, JSON.stringify({ job: job.input.job, paths: [], left_out: [], gaps: [], answers: [{ point: 'P1', done: false, answer: '두 흐름을 함께 바꿔야 한다', other: '제한은 끝에서 돌아가지 않는다' }] })), []);
  assert.equal(entry.flows[0].refused, undefined, 'nobody refused it');
  assert.equal(stormStep(storm, parts), 'update');
  const [both] = stormJobs(storm, parts, 'update', cards), present = Object.fromEntries(both.input.present.map((item) => [item.name, item]));
  assert.match(both.input.changes[0].text, /준비: 제한 확인이 없음 → 확인한다 \(제한은 끝에서 돌아가지 않는다\)/);
  const longer = { ...present['준비'], paths: [{ ...first, steps: [...first.steps, { run: '제한' }] }] }, say = (flows, more) => recordStormReply(storm, parts, both, JSON.stringify({ job: both.input.job, done: [{ change: 'C1', at: ['확인한다'] }], ...more, flows, untouched: [], gaps: [] })).join('\n');
  assert.match(say([longer]), /Never comes to an end/);
  assert.equal(say([longer, { ...present['제한'], paths: [{ name: '제한', each: '', steps: [command('확인한다', [['제한이 확인됨']])] }] }], { dropped: [{ what: '준비', why: '제한은 끝에서 돌아가지 않는다' }] }), '');
  assert.equal(storm.notes.length, 0);
});

test('a job sent back twice for the same reason is not run a third time, in this execution', async () => {
  assert.equal(sameRefusal(['nothing leads to the path "가"'], ['nothing leads to the path "나"']), true, 'the names a reply made up may differ');
  assert.equal(sameRefusal(['a'], ['a', 'b']), false);
  assert.equal(sameRefusal(undefined, ['a']), false);
  const { root, put } = workspace(), bin = join(root, 'bin'), log = join(root, 'calls.log');
  put('bin/package.json', '{"type":"module"}');
  put('bin/codex', `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nfor await (const chunk of process.stdin);\nappendFileSync(${JSON.stringify(log)}, 'x');\nfor (const event of [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { type: 'agent_message', text: '{"flows":[],"without_flow":[]}' } }]) console.log(JSON.stringify(event));\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  await writeExecutionInput(root, { schema_version: 1, execution_id: 'e1', skill: 'tactical-design', scope: '준비', input_refs: [], context: { workspace: { persona_binding: { provider: 'codex', model: 'm', reasoning_effort: 'low' } } } }, 'p1');
  const run = () => { const done = spawnSync(process.execPath, [script, 'run', '--execution-id', 'e1'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }); assert.equal(done.status, 0, done.stderr); return JSON.parse(done.stdout); };
  for (let count = 0; count < 2; count += 1) {
    const result = run();
    assert.match(result.next, /do not run again, return failed/);
    assert.equal(Object.keys(result.not_answered).length, 1);
    assert.equal(readFileSync(log, 'utf8'), 'xx');
  }
});
