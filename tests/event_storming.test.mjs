import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ROLE_IDS } from '../.harness/src/stakeholders/discussion.mjs';
import { decidedGaps, eventStormingFirst } from '../.harness/src/stakeholders/event-storming-phase.mjs';
import { activities, agreedOption, emptyStorm, joinSameGaps, recordStormAnswers, recordStormReply, requirementsGap, stormDocument, stormJobs, stormQuestions, stormReview, stormStep } from '../.harness/src/stakeholders/event-storming.mjs';
import { questionContextProblems } from '../.harness/src/workflow/questions.mjs';
import { evaluateTacticalDesignGate } from '../.harness/src/workflow/domain-model-gate.mjs';
import { revisionBrief } from '../.harness/src/workflow/requirements-brief.mjs';

const biz = (n, extra = '') => `### BIZ-0${n} 업무 ${n} (SD-01)\n\n**목적**: 준비\n\n#### 핵심 규칙: 준비\n\n##### INV-0${n} 준비 시작\n- 등록하면 준비${extra}\n\n#### 완료 조건\n\n##### AC-0${n} 준비 완료\n- 결과: 완료\n\n`;
const spec = (extra) => `# 요구사항 명세\n\n## 2. 업무\n\n${biz(1, extra)}${biz(2)}## 6. 공통\n\n### 6.1 범위\n\n없음\n`;
const cards = Object.fromEntries(ROLE_IDS.map((id) => [id, `card ${id}`]));
const option = (id, more = {}) => ({ id, label: `안 ${id}`, rule: `규칙 ${id}`, effect: `효과 ${id}`, example: `예 ${id}`, ...more });
const picture = (n, more = {}) => ({
  flows: [{ name: '성공', steps: ['C1', 'E1', 'P1', 'C2', 'E2'] }], events: [{ key: 'E1', at: [`T${n}`], event: `준비${n}이 끝남`, commands: ['C1'], changes: '검색 가능', refs: [`INV-0${n}`] }, { key: 'E2', event: '알림이 전달됨', commands: ['C2'], changes: '완료를 앎', refs: [`AC-0${n}`] }],
  commands: [{ key: 'C1', command: '등록한다', actors: ['플레이어'], reads: ['등록 자격'], rules: [`INV-0${n}`], refs: [`INV-0${n}`] }, { key: 'C2', command: '알린다', actors: ['알림 발송기'], reads: [], refs: [`AC-0${n}`] }], policies: [{ key: 'P1', when: 'E1', then: '알린다', command: 'C2', rules: [`INV-0${n}`], refs: [`AC-0${n}`] }],
  gaps: [{ case: `준비${n} 중에 삭제`, problem: '되살아날 수 있음', kind: 'missing', refs: [`INV-0${n}`], raised_by: ['LENS-TECH'], options: [option('O1'), option('O2')] }], no_event: [], ...more,
});
// What a reader answers to a job, whatever step it is of.
const answer = ({ input }, pick = {}) => JSON.stringify(input.task === 'find' ? { job: input.job, found: Object.fromEntries(input.activities.map(({ id }) => [id, { events: [{ event: '끝남', by: '플레이어', refs: [`INV-${id.slice(4)}`] }], open: [] }])) }
  : input.task === 'timeline' ? { job: input.job, events: input.activities.map(({ id, text }) => ({ key: `T${Number(id.slice(4))}`, biz: id, event: `준비${Number(id.slice(4))}이 끝남`, by: '플레이어', refs: [`INV-${id.slice(4)}`, ...new Set(text.match(/EX-\d+/g) ?? [])] })) }
  : input.task === 'order' ? { job: input.job, corrections: pick.order?.(input) ?? [] }
  : input.task === 'read' ? { job: input.job, positions: input.activities.map(({ id, picture: own }) => pick.read?.(input, id, own) ?? { biz: id, stance: 'agree', points: [] }) }
  : input.task === 'amend' ? { job: input.job, ...pick.amend(input) }
  : input.task === 'merge' ? { job: input.job, ...picture(Number(input.activity.id.slice(4)), pick.merge) }
    : input.task === 'update' ? { job: input.job, ...picture(Number(input.activity.id.slice(4)), { events: [...input.present.events.map((item) => ({ ...item, key: item.id, event: `${item.event} 고침` })), { key: 'new-2', event: '삭제됨', commands: ['new-1'], changes: '없음', refs: input.present.commands[0].refs }], commands: [...input.present.commands.map((item) => ({ ...item, key: item.id })), { key: 'new-1', command: '삭제한다', actors: ['플레이어'], reads: [], refs: input.present.commands[0].refs }], policies: input.present.policies.map((item) => ({ ...item, key: item.id })), flows: [...input.present.flows, { name: '삭제', steps: ['new-1', 'new-2'] }], gaps: [] }), shown: input.new_lines.map((item) => ({ ...item, entry: input.present.events[0].id })) }
      : input.task === 'probe' ? { job: input.job, gaps: pick.probe?.(input) ?? [] }
      : input.task === 'check' ? { job: input.job, checked: input.gaps.map((gap) => pick.check?.(gap) ?? { gap: gap.id, verdict: 'open', nearest: { rule: `INV-${gap.biz.slice(4)}`, quote: '등록하면 준비' }, both: ['남음', '사라짐'], against: [] }) }
      : { job: input.job, positions: input.gaps.map((gap) => ({ gap: gap.id, stance: 'agree', option: pick.option?.(input, gap) ?? 'O1', reason: '근거' })), same: pick.same ?? [] });
const drive = (storm, parts, until, pick) => {
  for (let step = stormStep(storm, parts), count = 0; !until.includes(step); step = stormStep(storm, parts)) {
    assert.ok((count += 1) < 15, `stuck at ${step}`);
    for (const job of stormJobs(storm, parts, step, cards)) assert.deepEqual(recordStormReply(storm, parts, job, answer(job, pick)), [], job.name);
    if (step === 'discuss') joinSameGaps(storm);
  }
  return storm;
};

test('the roles look on their own, one reader per activity merges, and what the rules leave open is asked once', () => {
  const parts = activities(spec()), storm = emptyStorm();
  assert.deepEqual(parts.map(({ id, name, rules }) => [id, name, rules]), [['BIZ-01', '업무 1', ['INV-01', 'AC-01']], ['BIZ-02', '업무 2', ['INV-02', 'AC-02']]]);
  assert.equal(stormStep(storm, parts), 'find');
  const find = stormJobs(storm, parts, 'find', cards);
  assert.equal(find.length, 8);
  assert.ok(find.every((job) => !JSON.stringify(job.input).includes('found')), 'no role sees another role');
  drive(storm, parts, ['ask'], { option: (input, gap) => (gap.id === 'Q-02' && /TECH|FINANCE/.test(input.job) ? 'O2' : 'O1') });
  assert.equal(agreedOption(storm.gaps[0]).id, 'O1');
  assert.equal(agreedOption(storm.gaps[1]), null);
  const questions = stormQuestions(storm, parts, 'run-1', '/x/event-storming.md');
  assert.deepEqual(questions.map((item) => item.question_id), ['run-1:1', 'run-1:2']);
  for (const question of questions) assert.deepEqual(questionContextProblems(question), []);
  assert.ok(!JSON.stringify(questions).includes('scope_effect'), 'the design stage takes no such field');
  assert.match(questions[1].options[1].consequence, /리드 개발자 동의: 근거/);
  const text = stormDocument(storm, parts);
  assert.match(stormReview(storm), /## 정해야 할 빈틈[\s\S]*Q-01[\s\S]*의견 일치[\s\S]*Q-02[\s\S]*의견이 갈림/);
  assert.match(text, /> 플레이어: 등록한다 {2}\n> → \*\*EV-01 준비1이 끝남\*\*/);
  assert.deepEqual([...new Set(text.match(/^#+ .*/gm).map((line) => line.replace(/BIZ-\d+ .*/, 'BIZ')))], ['# 이벤트 스토밍', '## BIZ', '### 이벤트', '### 커맨드', '### 정책', '### 지킬 규칙', '#### CMD-01 등록한다', '#### POL-01 알린다', '#### CMD-03 등록한다', '#### POL-02 알린다'], 'the result only, also while points are open');
  assert.match(text, /\| EV-03 \| 준비2이 끝남 \| CMD-03 \|/);
});

test('agreed open points are one question, and two roles calling two points the same join them', () => {
  const parts = activities(spec());
  const agreed = drive(emptyStorm(), parts, ['ask']);
  assert.equal(stormQuestions(agreed, parts, 'r', 'd').length, 1);
  assert.deepEqual(questionContextProblems(stormQuestions(agreed, parts, 'r', 'd')[0]), []);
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
  drive(storm, parts, ['ask'], { check });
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

test('decisions go to requirements first; then only the changed activity is brought up to date, with its ids', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['ask']);
  recordStormAnswers(storm, parts, { decisions: [{ gap: 'Q-01', rule: '삭제를 받는다', source: 'r:1' }] });
  assert.equal(stormStep(storm, parts), 'ask');
  assert.throws(() => recordStormAnswers(storm, parts, { confirm: 'r:1' }), /open points/);
  storm.gaps[1].options[0].keeps = true;
  recordStormAnswers(storm, parts, { decisions: [{ gap: 'Q-02', option: 'O1', source: 'r:2' }] });
  assert.equal(stormStep(storm, parts), 'return');
  assert.doesNotMatch(requirementsGap(storm), /BIZ-02/, 'what the rules already say is not written again');
  const changed = activities(spec('\n- 준비 중 삭제 → 결과 버림'));
  assert.deepEqual(stormJobs(storm, changed, stormStep(storm, changed), cards).map((job) => [job.name, job.input.task, job.input.decided]), [['merge-BIZ-01', 'update', [{ case: '준비1 중에 삭제', decision: '삭제를 받는다' }]]]);
  drive(storm, changed, ['confirm']);
  assert.deepEqual(storm.activities['BIZ-01'].storm.commands.map((item) => item.id), ['CMD-01', 'CMD-02', 'CMD-05']);
  assert.equal(storm.activities['BIZ-01'].storm.events[0].id, 'EV-01');
  assert.deepEqual(questionContextProblems(stormQuestions(storm, changed, 'r', 'd')[0]), []);
  recordStormAnswers(storm, changed, { changes: [{ biz: 'BIZ-02', text: '이름을 바꾼다' }] });
  assert.equal(stormStep(storm, changed), 'merge');
  drive(storm, changed, ['confirm']);
  recordStormAnswers(storm, changed, { confirm: 'r:3' });
  assert.equal(stormStep(storm, changed), 'done');

});

test('a reply is sent back for a rule nobody names, an unknown rule, a loose key or options that do not differ', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['merge']), [job] = stormJobs(storm, parts, 'merge', cards);
  const problems = (more) => recordStormReply(storm, parts, job, answer(job, { merge: more })).join('\n');
  assert.match(problems({ no_event: [], events: picture(1).events.map((item) => ({ ...item, refs: ['INV-01'] })), commands: picture(1).commands.map((item) => ({ ...item, refs: ['INV-01'] })), policies: picture(1).policies.map((item) => ({ ...item, refs: ['INV-01'] })) }), /Nothing names AC-01/);
  assert.match(problems({ policies: [{ key: 'P1', when: 'E9', then: 'x', refs: ['AC-01', 'INV-99'] }] }), /INV-99 is no rule[\s\S]*P1 needs then, and when/);
  assert.match(problems({ gaps: [{ ...picture(1).gaps[0], options: [option('O1'), option('O2', { effect: '효과 O1' })] }] }), /share an effect/);
  assert.match(recordStormReply(storm, parts, job, 'no json').join(), /"job": "merge-BIZ-01"/);
  assert.equal(problems({ gaps: [], no_event: [] }), '');
});

test('every line of a rule reaches the command that keeps it, in its own words', () => {
  const parts = activities(spec('\n1. 미공개 정보 공개 금지')), storm = drive(emptyStorm(), parts, ['merge']), [job] = stormJobs(storm, parts, 'merge', cards);
  assert.deepEqual(job.input.lines, { 'INV-01.1': '등록하면 준비', 'INV-01.2': '미공개 정보 공개 금지' });
  const reply = (rules, policy) => recordStormReply(storm, parts, job, answer(job, { merge: { commands: [{ ...picture(1).commands[0], rules }, picture(1).commands[1]], policies: [{ ...picture(1).policies[0], rules: policy ?? ['INV-01.1'] }] } })).join('\n');
  assert.match(reply(['INV-01.1']), /No entry keeps INV-01\.2 "미공개 정보 공개 금지"/, 'the id in refs is not enough');
  assert.match(reply(['INV-01', 'INV-09']), /INV-09 is no key of lines/);
  assert.equal(reply(['INV-01.1'], ['INV-01.2']), '');
  assert.match(stormDocument(storm, parts), /#### CMD-01 등록한다\n\n- \*\*INV-01 준비 시작\*\*\n {2}- 등록하면 준비\n\n#### POL-01 알린다\n\n- \*\*INV-01 준비 시작\*\*\n {2}- 미공개 정보 공개 금지/);
  const done = drive(storm, parts, ['ask']);
  delete done.activities['BIZ-01'].method;
  assert.deepEqual([stormStep(done, parts), stormJobs(done, parts, 'find', cards).map((item) => item.covers)], ['find', ROLE_IDS.map(() => ['BIZ-01'])], 'a picture of an earlier method is looked for again');
});

test('the grammar of the method: a policy is a decision of the requirements, and every path and exception reaches its outcome', () => {
  const parts = activities(spec().replace('#### 완료 조건', '##### EX-01 중복 등록\n- 처리: 거절\n\n#### 완료 조건')), storm = drive(emptyStorm(), parts, ['merge']), [job] = stormJobs(storm, parts, 'merge', cards), base = picture(1);
  const problems = (more) => recordStormReply(storm, parts, job, answer(job, { merge: more })).join('\n');
  assert.match(problems({}), /No event or policy shows what happens in EX-01[\s\S]*No entry keeps EX-01\.1/);
  const refused = { key: 'E3', event: '중복 등록이 거절됨', commands: ['C1'], changes: '등록 안 됨', rules: ['EX-01'], refs: ['EX-01'] }, whole = { events: [...base.events, refused], flows: [...base.flows, { name: '중복', steps: ['C1', 'E3'] }] };
  assert.match(problems({ ...whole, flows: base.flows }), /E3 is in no flow/);
  assert.match(problems({ ...whole, flows: [...whole.flows, { name: '끊김', steps: ['E1', 'C1'] }] }), /끊김 stops before its outcome/);
  assert.match(problems({ ...whole, policies: [{ ...base.policies[0], rules: [] }] }), /P1 has no rules: a policy is a reaction the requirements decided/);
  assert.equal(problems({ ...whole, commands: [base.commands[0]], events: [base.events[0], { ...base.events[1], commands: ['C1'] }, refused], policies: [], flows: [{ name: '성공', steps: ['C1', 'E1', 'E2'] }, whole.flows[1]] }), '', 'events may follow each other without a policy');
  assert.match(problems({ ...whole, events: [{ ...base.events[0], commands: [] }, base.events[1], refused] }), /E1: commands must name[\s\S]*or cause/);
  assert.match(problems({ ...whole, events: [base.events[0], refused] }), /C2 leads to no event/);
  assert.match(problems({ ...whole, policies: [{ ...base.policies[0], when: ['E1', 'E9'] }] }), /P1 needs then, and when/);
  assert.equal(problems({ ...whole, policies: [{ ...base.policies[0], when: ['E1', 'E3'] }] }), '');
  assert.match(stormDocument(storm, parts), /\| POL-\d+ \| EV-\d+ 준비1이 끝남 \/ EV-\d+ 중복 등록이 거절됨 \| 알린다 \| CMD-\d+ \|/);
  assert.match(stormDocument(storm, parts), /> \*정책 POL-\d+: 알린다\* {2}\n> 알림 발송기: 알린다 {2}\n> → \*\*EV-\d+ 알림/);
});

test('a changed activity is told what changed, and every new line has to reach an entry', () => {
  const storm = drive(emptyStorm(), activities(spec()), ['ask']), changed = activities(spec('\n- 룰북 변경 시 결과 초기화'));
  const [job] = stormJobs(storm, changed, 'merge', cards), whole = JSON.parse(answer(job)), line = '- 룰북 변경 시 결과 초기화';
  assert.deepEqual([job.input.new_lines, job.input.changed.map((item) => [item.rule, item.before.includes('초기화'), item.now.includes('초기화')])], [[{ rule: 'INV-01', line }], [['INV-01', false, true]]]);
  const problems = (more) => recordStormReply(storm, changed, job, JSON.stringify({ ...whole, ...more })).join('\n');
  assert.match(problems({ shown: [] }), /shown misses INV-01/, 'the id alone does not show that the new content went in');
  assert.match(problems({ events: job.input.present.events.map((item) => ({ ...item, key: item.id })) }), /EV-01 reads as before the change/);
  assert.match(problems({ shown: [{ rule: 'INV-01', line, entry: 'EV-99' }] }), /EV-99 is no key/);
  assert.equal(problems({ shown: [{ rule: 'INV-01', line, why: '표시만 바뀜' }] }), '');
  assert.match(stormReview(storm), /표에 넣지 않은 내용[\s\S]*INV-01[\s\S]*표시만 바뀜/);
});

test('the roles look once at rules that changed, and an answered point stays while its words do', () => {
  const parts = activities(spec()), check = (gap) => (/중에 삭제/.test(gap.case) ? { gap: gap.id, verdict: 'answered', answered_by: [{ rule: `INV-${gap.biz.slice(4)}`, quote: '등록하면 준비' }], answer: '준비한다' } : undefined);
  const storm = drive(emptyStorm(), parts, ['confirm'], { check });
  recordStormAnswers(storm, parts, { confirm: 'r:1' });
  const changed = activities(spec('\n- 준비 중 삭제 → 결과 버림'));
  drive(storm, changed, ['probe']);
  assert.deepEqual(storm.answered.map((gap) => gap.id), ['Q-01', 'Q-02'], 'the quoted words are still there');
  const jobs = stormJobs(storm, changed, 'probe', cards);
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs[0].input.changed.map(({ biz, rule }) => [biz, rule]), [['BIZ-01', 'INV-01']]);
  assert.match(jobs[0].input.changed[0].now, /결과 버림/);
  assert.doesNotMatch(jobs[0].input.changed[0].before, /결과 버림/);
  assert.deepEqual(jobs[0].input.activities.map((item) => item.id), ['BIZ-01']);
  assert.match(jobs[0].input.other_events[0], /^BIZ-02 업무 2: 준비2이 끝남/);
  const gap = { case: '버린 뒤 다시 등록', problem: '정해지지 않음', kind: 'missing', refs: ['INV-01'], options: [option('O1'), option('O2')] };
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, gaps: [{ ...gap, refs: ['INV-02'] }] })).join(), /of the activities given/);
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, gaps: [gap, gap, gap] })).join(), /at most 2/);
  assert.match(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, gaps: [], outdated: ['Q-99'] })).join(), /Q-99 is no id of answered/);
  assert.deepEqual(recordStormReply(storm, changed, jobs[0], JSON.stringify({ job: jobs[0].name, gaps: [], outdated: ['Q-02'] })), []);
  drive(storm, changed, ['ask'], { probe: (input) => (/TECH/.test(input.job) ? [gap] : []) });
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
  assert.ok(existsSync(result.document));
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
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify({ ...storm, confirmed_by: 'r:1' }));
  assert.equal(first({ user_revision: true }), false);
  assert.equal(first({ reopen: { reason: 'dependency_gap' } }), false);
  assert.equal(first({ reopen: { reason: 'upstream_changed' } }), true);
  put('docs/specs/p1/requirements.md', '# 요구사항\n\n옛 형식\n');
  assert.equal(first(), false);
});

test('the roles correct the timeline together and read the whole; only what somebody objects to is put right and read again', () => {
  const parts = activities(spec()), storm = drive(emptyStorm(), parts, ['timeline']), [timeline] = stormJobs(storm, parts, 'timeline', cards);
  assert.deepEqual(Object.keys(timeline.input.activities[0].found), ROLE_IDS);
  assert.match(recordStormReply(storm, parts, timeline, JSON.stringify({ job: 'timeline', events: [{ key: 'T1', biz: 'BIZ-01', event: '끝남', by: '플레이어', refs: ['INV-01'] }] })).join('\n'), /BIZ-02 has no event/);
  drive(storm, parts, ['order']);
  assert.match(recordStormReply(storm, parts, stormJobs(storm, parts, 'order', cards)[0], JSON.stringify({ job: `order-${ROLE_IDS[0]}`, corrections: [{ biz: 'BIZ-01', about: ['T9'], text: '늦음' }] })).join(), /T9 is no key/);
  drive(storm, parts, ['merge'], { order: (input) => (/TECH/.test(input.job) ? [{ biz: 'BIZ-01', about: ['T1'], text: '등록 뒤에 온다' }] : []) });
  const [job] = stormJobs(storm, parts, 'merge', cards);
  assert.deepEqual([job.input.timeline.map((item) => item.key), job.input.corrections, job.input.other_events], [['T1'], [{ by: 'LENS-TECH', about: ['T1'], text: '등록 뒤에 온다' }], [{ biz: 'BIZ-02', event: '준비2이 끝남' }]]);
  const problems = (more) => recordStormReply(storm, parts, job, answer(job, { merge: more })).join('\n');
  assert.match(problems({ events: picture(1).events.map((item) => ({ ...item, at: [] })) }), /The timeline has T1/);
  assert.match(problems({ policies: [{ ...picture(1).policies[0], when: 'BIZ-02: 없는 일' }] }), /is no event of other_events/);
  assert.match(problems({ flows: [{ name: '이어짐', steps: ['BIZ-02: 없는 일', 'C1', 'E1', 'P1', 'C2', 'E2'] }] }), /BIZ-02: 없는 일 is no key/);
  assert.equal(problems({ flows: [{ name: '이어짐', steps: ['BIZ-02: 준비2이 끝남', 'C1', 'E1', 'P1', 'C2', 'E2'] }, { name: '알림만', steps: ['E2'] }], policies: [{ ...picture(1).policies[0], when: 'BIZ-02: 준비2이 끝남' }] }), '');
  assert.match(stormDocument(storm, parts), /> → \*\*BIZ-02: 준비2이 끝남\*\*/);
  drive(storm, parts, ['read']);
  const point = { about: ['CMD-01'], problem: '권한 확인이 없음', should: '권한을 먼저 확인한다' }, objecting = (stance) => ({ read: (input, id) => (/SECURITY/.test(input.job) && id === 'BIZ-01' ? { biz: id, stance, points: [point] } : null) });
  const amend = (input) => ({ ...picture(1), events: input.present.events.map((item) => ({ ...item, key: item.id })), commands: input.present.commands.map((item) => ({ ...item, key: item.id, reads: ['권한'] })), policies: input.present.policies.map((item) => ({ ...item, key: item.id })), flows: input.present.flows, gaps: [], answers: input.points.map((item) => ({ point: item.id, answer: '권한을 확인 정보로 넣었다' })) });
  const security = stormJobs(storm, parts, 'read', cards).find((item) => /SECURITY/.test(item.name));
  assert.match(recordStormReply(storm, parts, security, JSON.stringify({ job: security.name, positions: [{ biz: 'BIZ-01', stance: 'reject', points: [] }, { biz: 'BIZ-02', stance: 'agree', points: [] }] })).join(), /amend and reject need points/);
  drive(storm, parts, ['amend'], objecting('amend'));
  const [change] = stormJobs(storm, parts, 'amend', cards);
  assert.deepEqual([change.name, change.input.points], ['amend-BIZ-01-1', [{ id: 'P1', by: '보안 전문가', ...point }]]);
  assert.match(recordStormReply(storm, parts, change, JSON.stringify({ job: change.name, ...amend(change.input), answers: [] })).join(), /answers misses P1/);
  assert.deepEqual(recordStormReply(storm, parts, change, JSON.stringify({ job: change.name, ...amend(change.input) })), []);
  const again = stormJobs(storm, parts, 'read', cards);
  assert.deepEqual([again.map((item) => item.name), again[0].input.activities[0].your_points[0].answer], [['read-LENS-SECURITY-BIZ-01-2'], '권한을 확인 정보로 넣었다']);
  assert.equal(storm.gaps.length, 2, 'open points stay over an amendment');
  const apart = drive(structuredClone(storm), parts, ['probe', 'check'], { ...objecting('reject'), amend });
  assert.equal(apart.activities['BIZ-01'].amended, 2);
  apart.gaps = [];
  assert.match(JSON.stringify(stormQuestions(apart, parts, 'r', 'd')), /합의 안 됨 \(BIZ-01\) 보안 전문가: 권한 확인이 없음/);
  assert.deepEqual(questionContextProblems(stormQuestions(apart, parts, 'r', 'd')[0]), []);
  assert.match(stormReview(apart), /## 역할들이 합의하지 못한 점/);
  assert.equal(stormStep(drive(storm, parts, ['check']), parts), 'check');
});
