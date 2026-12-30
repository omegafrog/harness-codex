import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addIssues, carriedDecisions, checkDiscussion, checkInput, collectReplies, confirmIntent, intentConfirmed, objected, openFinalRound, openRounds, recordReply, renderSections, roundInput, setIssues, toConfirm, startDiscussion, validateIntent, writeSections, openIdeas, validateProposals, recordCheck } from '../.harness/src/stakeholders/discussion.mjs';
import { issueQuestions, issueWordingProblems, withIssueQuestions } from '../.harness/src/stakeholders/issue-questions.mjs';
import { assertQuestionContext } from '../.harness/src/workflow/questions.mjs';
import { unconfirmedIntentDecision } from '../.harness/src/stakeholders/start-guard.mjs';
import { refreshDiscussionSections } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import { declaredAnswers } from '../.harness/src/workflow/answer-text.mjs';
import { ownSectionErrors } from '../.harness/src/workflow/output-schema.mjs';
import { INTENT, opinions, started } from './support/discussion.mjs';

const unconfirmed = () => { const ledger = structuredClone(started('환불 기능', null)); ledger.intent.items.find((item) => item.kind === 'budget').unknown = true; return ledger; };

test('the answer on the intent fills the unknown item, corrects a named one and confirms the rest', () => {
  const ledger = unconfirmed();
  const budget = ledger.intent.items.find((item) => item.kind === 'budget').id;
  assert.throws(() => roundInput(ledger, 'LENS-TECH', 1), /confirm --input/);
  assert.throws(() => confirmIntent(ledger, { source: 'run-1:1', changes: [] }), /still unknown/);
  assert.throws(() => confirmIntent(ledger, { source: '사용자', changes: [] }), /source must be/);
  const done = confirmIntent(ledger, { source: 'run-1:1', changes: [{ id: budget, text: '구독 한도 안' }, { id: 'INT-02', text: '승인자만 환불하고 다시 실패하면 보류한다' }] });
  assert.ok(intentConfirmed(done));
  assert.equal(done.intent.items.find((item) => item.id === 'INT-02').text, '승인자만 환불하고 다시 실패하면 보류한다');
  assert.equal(roundInput(done, 'LENS-FINANCE', 1).intent.find((item) => item.id === budget).text, '구독 한도 안');
  assert.ok(!intentConfirmed(ledger), 'the record before the answer is not changed');
});

test('choosing to change something needs the words of the change', () => {
  const questions = [{ question_id: 'run-1:1', title: '의도 확인', options: [{ id: 'confirm', label: '맞음' }, { id: 'revise', label: '고칠 내용이 있음' }] }];
  assert.match(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'revise' }] }).clarification, /own words/);
  assert.equal(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'revise', text: '채우고 확정' }] }).answers[0].answer, '고칠 내용이 있음 (revise): 채우고 확정');
  assert.ok(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'confirm' }] }).answers);
});

test('a merged stage cannot wait for its own section, and can hand back to an earlier stage', () => {
  const blocked = (owner_stage) => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { code: 'DEPENDENCY_INCOMPLETE', owner_stage } });
  assert.equal(ownSectionErrors('discover', blocked('stakeholder-analysis'))[0].rule, 'own_section_dependency');
  assert.equal(ownSectionErrors('requirements', blocked('stakeholder-analysis')), null);
  assert.equal(ownSectionErrors('requirements', blocked('subdomain-candidates'))[0].rule, 'own_section_dependency', 'splitting the work is requirements\' own');
  assert.equal(ownSectionErrors('tactical-code', blocked('tactical-code')), null);
});

test('no role starts before the intent is confirmed, and differing sections are written again by code', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'intent-guard-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const io = join(root, '.io');
  for (const path of ['runtime/orchestrator', 'runtime/stakeholders/plan-a', 'plan-a/discover/run-2']) mkdirSync(join(io, path), { recursive: true });
  writeFileSync(join(io, 'runtime/orchestrator/state.json'), JSON.stringify({ stages: { discover: { status: 'running', execution_id: 'run-2' } } }));
  const save = (ledger) => writeFileSync(join(io, 'runtime/stakeholders/plan-a/discussion.json'), JSON.stringify(ledger));
  const spawn = (agent_type) => ({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_input: { agent_type }, cwd: root });
  const before = unconfirmed(); save(before);
  assert.match(unconfirmedIntentDecision(spawn('stakeholder_persona')), /confirm/);
  assert.equal(unconfirmedIntentDecision(spawn('workflow_stage')), null);
  const after = confirmIntent(before, { source: 'run-1:1', changes: [{ id: before.intent.items.find((item) => item.unknown).id, text: '월 10만원' }] });
  save(after);
  assert.equal(unconfirmedIntentDecision(spawn('stakeholder_persona')), null);

  const document = join(root, 'docs/specs/plan-a/stakeholder-analysis.md');
  mkdirSync(join(root, 'docs/specs/plan-a'), { recursive: true });
  writeFileSync(document, `${writeSections('# 분석\n', before)}\n## 요청과 범위\n\n작업자가 쓴 글\n`);
  const refresh = () => refreshDiscussionSections({ root, input: { session_directory: io }, planSetId: 'plan-a', draftExecutionId: 'run-2' });
  assert.equal(await refresh(), true);
  assert.match(readFileSync(document, 'utf8'), /사용자 확인: run-1:1[\s\S]*작업자가 쓴 글/);
  assert.equal(await refresh(), false);
  writeFileSync(document, `${readFileSync(document, 'utf8')}\n- 추천 조합 시나리오: 두 추천을 함께 쓴다.\n`);
  assert.equal(await refresh(), false, 'the scenario stays while questions are asked');
  assert.equal(await refreshDiscussionSections({ root, input: { session_directory: io }, planSetId: 'plan-a', draftExecutionId: 'run-2', completed: true }), true);
  assert.doesNotMatch(readFileSync(document, 'utf8'), /추천 조합/);
});

test('a discussion started again keeps the decisions of the user and opens only what is new', () => {
  const ledger = unconfirmed();
  const budget = ledger.intent.items.find((item) => item.unknown).id;
  let done = confirmIntent(ledger, { source: 'run-1:1', changes: [{ id: budget, text: '한 달에 총 24시간' }] });
  const option = (option_id, extra = {}) => ({ option_id, label: option_id, statement: `${option_id} 규칙`, gain: 'g', cost: 'c', risk: 'r', example: 'e', ...extra });
  done = { ...done, issues: [{ issue_id: 'ISS-01', name: '환불 기간', question: '며칠?', intent_ids: ['INT-01'], ideas: ['IDEA-01'], concerns: [], proposals: [], options: [option('O1'), option('O2')], decision: { option_id: 'O1', source: 'run-1:2' } }] };
  const idea = { name: '모험 시작', quote: 'q', source: 'feedback', excerpt: 'x', offered: false, settled: [] };
  const goal = { source: 'run-2:feedback', changes: [{ id: 'INT-90', kind: 'goal', text: '새 목표', measure: '측정' }], ideas: [idea] };
  assert.throws(() => confirmIntent(done, goal), /restart/);
  assert.throws(() => confirmIntent(done, { ...goal, changes: [{ id: 'INT-01', text: '새 목표' }] }, { restart: true }), /INT-01 is confirmed/);
  assert.equal(confirmIntent(done, { ...goal, changes: [{ id: 'INT-01', text: '새 목표', withdrawn: '그 목표는 취소' }] }, { restart: true }).intent.items[0].text, '새 목표');
  // A new goal is discussed as how to reach it, also when the worker names no part; what was discussed to the end stays closed.
  const reach = confirmIntent(done, { ...goal, ideas: [] }, { restart: true });
  assert.deepEqual(openIdeas(reach).map((item) => [item.goal, item.name]), [['INT-90', '달성 방법: 새 목표']]);
  const at = openIdeas(reach)[0].id;
  const reached = { ...reach, issues: [{ ...done.issues[0], issue_id: 'ISS-02', ideas: [at] }] };
  const anew = confirmIntent(reached, { source: 'run-3:feedback' }, { restart: true });
  assert.deepEqual([openIdeas(anew).map((item) => item.id), anew.carried.length], [[at], 2], 'discussing again asks what still lacks to reach the goal');
  const say = (stance, proposals) => validateProposals(reach, 'LENS-TECH', { opinions: [{ idea: at, stance, opinion: '의견' }], proposals });
  assert.match(say('support', []).problems.join(), /how to reach INT-90/);
  assert.equal(say('none', []).ok, true);
  assert.equal(say('support', [{ statement: '첫 장면 전에 인물과 장소를 함께 찾는다', intent_id: 'INT-90', ideas: [at], reason: '이유', options: [] }]).ok, true);
  assert.throws(() => confirmIntent(done, { source: 'run-2:feedback', changes: [{ id: 'INT-91', kind: 'must', text: '새 조건' }] }, { restart: true }), /nothing to discuss/);
  const again = confirmIntent(done, goal, { restart: true });
  assert.deepEqual([again.issues.length, again.carried.map((issue) => issue.issue_id)], [0, ['ISS-01']]);
  assert.equal(again.ideas.at(-1).name, '모험 시작');
  assert.ok(again.ideas[0].settled.some((rule) => rule.rule === 'ISS-01'));
  assert.equal(roundInput(again, 'LENS-TECH', 1).decided[0].rule, 'ISS-01');
  assert.match(renderSections(again), /### ISS-01 환불 기간/);
  // A conflict an earlier check did not see between the same decision and the same item is answered by that decision.
  const judge = (state, result) => recordCheck(structuredClone(state), { checks: state.intent.items.map((item) => ({ intent_id: item.id, result: item.id === 'INT-01' ? result : 'reflected', by: ['ISS-01'], what: '다름' })) }).open.length;
  const passed = structuredClone(done); recordCheck(passed, { checks: done.intent.items.map((item) => ({ intent_id: item.id, result: 'reflected', by: ['ISS-01'], what: null })) });
  const later = confirmIntent(passed, goal, { restart: true });
  assert.deepEqual([judge(later, 'conflict'), judge(later, 'missing'), judge(again, 'conflict')], [0, 1, 1]);
  // Only the part no decision settles is discussed, and a goal whose measure the user never said is asked before any role starts.
  assert.deepEqual(roundInput(again, 'LENS-TECH', 1).ideas.map((item) => item.name).includes(ledger.ideas[0].name), false);
  const words = [{ input: 'feedback', words: '시작할 때 품질을 높여' }], handled = [{ input: 'feedback', items: ['INT-90'] }];
  const guessed = confirmIntent(done, { ...goal, handled, changes: [{ ...goal.changes[0], measure: 'unknown' }] }, { restart: true, inputs: words });
  assert.deepEqual([intentConfirmed(guessed), toConfirm(guessed), guessed.carried.length], [false, ['INT-90'], 1]);
  assert.throws(() => roundInput(guessed, 'LENS-TECH', 1), /not recorded/);
  const answer = [{ input: 'run-3:1', words: '첫 장면이 시나리오와 맞아야 한다' }];
  const reply = (change) => confirmIntent(guessed, { source: 'run-3:1', handled: [{ input: 'run-3:1', items: ['INT-90'] }], changes: [{ id: 'INT-90', text: '기준 문장', ...change }] }, { inputs: answer });
  assert.throws(() => reply({ measure: '정답률' }), /do not ask again/, 'an answered goal is never asked again');
  const plain = reply({ measure: '첫 장면이 시나리오와 맞아야 한다' });
  assert.deepEqual([intentConfirmed(plain), plain.intent.items.find((item) => item.id === 'INT-90').text], [true, '새 목표'], 'the words themselves are enough and the goal stays');
  const settled = confirmIntent(guessed, { source: 'run-3:1', handled: [{ input: 'run-3:1', items: ['INT-90'] }], changes: [{ id: 'INT-90', text: '새 목표', measure: '첫 장면이 시나리오와 맞는다', measure_quote: '첫 장면이 시나리오와 맞아야' }] }, { inputs: answer });
  assert.deepEqual([intentConfirmed(settled), settled.carried.length, settled.intent.answers.length], [true, 1, 2]);
  assert.equal(checkInput(again).decisions[0].issue_id, 'ISS-01');
  assert.deepEqual(confirmIntent(again, { ...goal, ideas: [], no_new_part: '이미 있다' }, { restart: true }).carried.length, 1, 'a second restart keeps them too');
  const change = (option_id) => ({ ...again, issues: [{ issue_id: 'ISS-02', name: 'n', question: 'q', intent_ids: ['INT-90'], ideas: [], concerns: [], proposals: [], changes: ['ISS-01'], options: [option('O1', { keeps: true }), option('O2')], decision: { option_id, source: 'run-2:1' } }] });
  assert.equal(carriedDecisions(change('O1')).length, 1);
  assert.equal(carriedDecisions(change('O2')).length, 0, 'the newer decision replaces it');
});

test('every word the user gave is placed in the intent or explained, and a correction can restart the discussion', () => {
  const ledger = unconfirmed();
  const budget = ledger.intent.items.find((item) => item.unknown).id;
  const inputs = [{ input: 'run-1:2', words: '월 24시간' }, { input: 'feedback', words: '다시 실패하면 보류한다' }];
  const changes = [{ id: budget, text: '한 달에 총 24시간' }];
  const confirm = (extra, options) => confirmIntent(ledger, { source: 'run-1:1', changes, ...extra }, { inputs, ...options });
  assert.throws(() => confirm({ handled: [{ input: 'run-1:2', items: [budget] }] }), /feedback: 다시 실패하면 보류한다/);
  assert.throws(() => confirm({ handled: [{ input: 'run-1:2', items: [budget] }, { input: 'feedback', items: ['INT-02'] }] }), /feedback/, 'the named item must really be changed');
  const done = confirm({ changes: [...changes, { id: 'INT-02', text: '다시 실패하면 보류한다' }], handled: [{ input: 'run-1:2', items: [budget] }, { input: 'feedback', items: ['INT-02'] }] });
  assert.deepEqual(checkInput(done).user_answers, inputs.map((entry, i) => ({ ...entry, placed: [[budget], ['INT-02']][i] })), 'the independent check sees the words and where they went');
  done.proposals['LENS-TECH'] = [];
  const again = { source: 'run-1:1', changes: [{ id: 'INT-02', text: '고침', withdrawn: '보류는 취소' }] };
  assert.throws(() => confirmIntent(done, again), /restart/);
  assert.deepEqual(confirmIntent(done, again, { restart: true }).proposals, {});
});

const proposal = (statement) => ({ statement, intent_id: 'INT-02', ideas: ['IDEA-01'], reason: '이유', options: [] });
const seen = () => ({ opinions: opinions(started()) });
const issue = (id, proposals) => ({ issue_id: id, name: id, question: '무엇?', intent_ids: ['INT-02'], ideas: ['IDEA-01'], proposals, options: ['O1', 'O2'].map((option_id) => ({ option_id, label: `${option_id} 안`, example: `환불 한 건에 ${option_id}`, statement: option_id, gain: `g ${option_id}`, cost: 'c', risk: 'r' })) });
const stop = (persona_id, reply) => ({ agent_id: persona_id, result: JSON.stringify({ persona_id, ...reply }) });
const ROLES4 = ['LENS-DOMAIN', 'LENS-TECH', 'LENS-SECURITY', 'LENS-FINANCE'];

test('a proposal is left out only when it is decided, and its role can bring it back', () => {
  const ledger = started();
  const round1 = ROLES4.map((id) => stop(id, { ...seen(id), proposals: id === 'LENS-SECURITY' ? [proposal('지시문 차단'), proposal('승인자만 환불')] : [] }));
  const first = collectReplies(ledger, 1, round1);
  assert.deepEqual([Object.values(first.results).map((item) => item.status), first.missing.length], [Array(4).fill('recorded'), 1]);
  assert.deepEqual(collectReplies(ledger, 1, round1).results, {}, 'a message is recorded once');
  const out = (extra) => setIssues(ledger, { issues: [issue('ISS-01', ['LENS-SECURITY-2'])], not_discussed: [{ proposal_id: 'LENS-SECURITY-1', why: '새 세부 요구다', ...extra }] });
  assert.throws(() => out({}), /make it an issue/);
  assert.throws(() => out({ over_limit: true }), /make it an issue/);
  assert.throws(() => out({ settled_by: 'INT-99' }), /settled_by must name/);
  const made = out({ settled_by: 'INT-02' });
  assert.equal(roundInput(made, 'LENS-SECURITY', 2).left_out[0].settled_by, 'INT-02');
  assert.equal(roundInput(made, 'LENS-TECH', 2).left_out, undefined);
  const agree = { summary: 's', positions: [{ issue_id: 'ISS-01', stance: 'agree', option_id: 'O1', reason: 'r', gain: 'g', concession: 'c' }] };
  assert.equal(collectReplies(made, 2, [stop('LENS-TECH', { round: 2, ...agree, objections: [{ proposal_id: 'LENS-SECURITY-1', reason: '덧붙인 말' }] })]).results['LENS-TECH'].status, 'recorded');
  assert.match(made.replies[0].summary, /덧붙인 말/, 'an objection to another role\'s proposal stays as words');
  assert.deepEqual(objected(made), []);
  const second = collectReplies(made, 2, ROLES4.map((id) => stop(id, { round: 2, ...agree, ...(id === 'LENS-SECURITY' ? { objections: [{ proposal_id: 'LENS-SECURITY-1', reason: 'INT-02는 지시문을 정하지 않는다' }] } : {}) })));
  assert.match(second.missing.join(), /LENS-SECURITY-1/);
  assert.throws(() => openFinalRound(made), /지시문을 정하지 않는다/);
  const added = addIssues(made, { issues: [issue('ISS-02', ['LENS-SECURITY-1'])] });
  assert.deepEqual([objected(added), openRounds(added).length], [[], 4]);
  openFinalRound(added);
  assert.deepEqual(roundInput(added, 'LENS-FINANCE', 3).issues.map((item) => item.issue_id), ['ISS-02'], 'every role answers the new issue, the agreed one is closed');
  collectReplies(added, 3, ROLES4.map((id) => stop(id, { round: 3, summary: 's', positions: [{ ...agree.positions[0], issue_id: 'ISS-02' }] })));
  assert.deepEqual(openRounds(added), []);
});

test('when every proposal is left out, its role still gets the chance to object', () => {
  const ledger = started();
  collectReplies(ledger, 1, ROLES4.map((id) => stop(id, { ...seen(id), proposals: id === 'LENS-TECH' ? [proposal('기록')] : [] })));
  const made = setIssues(ledger, { issues: [], not_discussed: [{ proposal_id: 'LENS-TECH-1', why: '정했다', settled_by: 'INT-02' }] });
  assert.deepEqual(openRounds(made), ['LENS-TECH: 2라운드']);
  collectReplies(made, 2, [stop('LENS-TECH', { round: 2, summary: '동의', positions: [] })]);
  assert.deepEqual(openRounds(made), []);
});

test('every role speaks to every part of the idea, and what the material offers is taken or left by the user', () => {
  assert.match(validateIntent({ items: INTENT.map(({ measure, ...item }) => item) }).join(), /what gets better/);
  const start = (ideas, topics_left_out = [{ topic: '학습 방향', source: '자료 10장', why: '배경 설명이다' }]) => startDiscussion(null, { request: '검색 개선', ideas, topics_left_out, intent: { items: INTENT, confirmed_by: 'e:1' } });
  assert.throws(() => start([{ name: '검색', settled: [] }]), /offered must be/);
  assert.throws(() => start([{ name: '검색', offered: true }]), /settled must list/);
  assert.throws(() => start([{ name: '검색', offered: true, settled: [] }], null), /topics_left_out/);
  const ledger = start([{ name: '결합 검색', offered: true, settled: [{ rule: 'INV-65', text: '두 검색을 합친다' }] }, { name: '질문 나누기', offered: true, settled: [] }]);
  const view = (idea, stance = 'support') => ({ idea, stance, opinion: '이유' });
  const both = [view('IDEA-01'), view('IDEA-02')];
  const say = (role, opinions, proposals = []) => recordReply(structuredClone(ledger), role, 1, { opinions, proposals });
  for (const role of ROLES4) assert.match(say(role, [view('IDEA-01')]).problems.join(), /exactly one for each of IDEA-02/, 'no role may skip a part of the idea');
  assert.match(say('LENS-FINANCE', [view('IDEA-01'), view('IDEA-02', 'change')]).problems.join(), /change needs a proposal/);
  assert.match(say('LENS-TECH', both, [{ ...proposal('x'), ideas: ['IDEA-09'] }]).problems.join(), /must name the IDEA-nn/);
  for (const role of ROLES4) assert.equal(recordReply(ledger, role, 1, { opinions: role === 'LENS-FINANCE' ? [view('IDEA-01', 'concern'), view('IDEA-02', 'none')] : both, proposals: [] }).status, 'recorded');
  const take = (...takes) => ({ ...issue('ISS-01', []), ideas: ['IDEA-02'], options: issue('ISS-01', []).options.map((option, index) => ({ ...option, takes: takes[index] ?? [] })) });
  const settled = [{ concern: 'LENS-FINANCE:IDEA-01', settled_by: 'INV-65', why: '이미 합쳐서 찾는다' }];
  assert.throws(() => setIssues(ledger, { issues: [], concerns_settled: settled }), /IDEA-02 질문 나누기: no issue discusses it/);
  assert.throws(() => setIssues(ledger, { issues: [take()], concerns_settled: settled }), /take it or not/, 'a rule on measuring does not decide the idea');
  assert.throws(() => setIssues(ledger, { issues: [{ ...take(['IDEA-02']), ideas: ['IDEA-01', 'IDEA-02'] }] }), /LENS-FINANCE:IDEA-01: no issue answers this concern/, 'an issue on something else does not answer it');
  assert.throws(() => setIssues(ledger, { issues: [take(['IDEA-02'])], concerns_settled: [{ ...settled[0], settled_by: 'INT-01' }] }), /must name a rule the service already has/);
  const made = setIssues(ledger, { issues: [take(['IDEA-02'])], concerns_settled: settled });
  const seenBy = roundInput(made, 'LENS-FINANCE', 2).issues[0];
  assert.deepEqual(seenBy.said.map((item) => [item.role, item.stance, item.about]), [['비즈니스 도메인 전문가', '찬성', '질문 나누기'], ['리드 개발자', '찬성', '질문 나누기'], ['보안 전문가', '찬성', '질문 나누기']]);
  const text = renderSections(made);
  assert.match(text, /\| IDEA-02 질문 나누기 \(자료의 제안\) \| 없음 \| 비즈니스 도메인 전문가: \*\*찬성\*\* — 이유.*\| ISS-01 \|/);
  assert.match(text, /토의하지 않은 주제\n\n- 학습 방향 \(자료 10장\) — 배경 설명이다/);
});

test('a proposal made out of a concern is not set aside because the user asked for the idea', () => {
  const ledger = started();
  for (const role of ROLES4) recordReply(ledger, role, 1, { opinions: opinions(ledger, role === 'LENS-SECURITY' ? 'concern' : 'support'), proposals: role === 'LENS-SECURITY' ? [proposal('남의 결제는 환불하지 못한다')] : [] });
  const out = { proposal_id: 'LENS-SECURITY-1', why: '환불은 이미 요청했다', settled_by: 'INT-01' };
  const other = { ...issue('ISS-01', []), concerns: ['LENS-SECURITY:IDEA-01'] };
  assert.throws(() => setIssues(ledger, { issues: [other], not_discussed: [out] }), /does not answer how it is done/);
  assert.equal(setIssues(ledger, { issues: [{ ...other, proposals: ['LENS-SECURITY-1'] }] }).issues.length, 1);
});

test('a small request every role supports needs no issue and no further round', () => {
  const ledger = started('버튼 문구를 저장으로 바꾼다');
  for (const role of ROLES4) recordReply(ledger, role, 1, { opinions: opinions(ledger, role === 'LENS-DOMAIN' ? 'support' : 'none'), proposals: [] });
  assert.deepEqual(openRounds(setIssues(ledger, { issues: [] })), []);
});

test('code writes the questions on the issues, and they take the place of what the worker wrote', (t) => {
  const ledger = started();
  collectReplies(ledger, 1, ROLES4.map((id) => stop(id, { ...seen(), proposals: id === 'LENS-TECH' ? [proposal('기록'), proposal('알림'), proposal('취소')] : [] })));
  const made = setIssues(ledger, { issues: [1, 2, 3].map((n) => issue(`ISS-0${n}`, [`LENS-TECH-${n}`])) });
  assert.deepEqual(issueWordingProblems(made), []);
  assert.match(issueWordingProblems({ ...made, issues: [{ ...made.issues[0], options: made.issues[0].options.map((option) => ({ ...option, gain: 'g' })) }] }).join(), /repeats the gain/);
  const say = (round) => collectReplies(made, round, ROLES4.map((id) => stop(id, { round, summary: 's', positions: (round === 2 ? ['ISS-01', 'ISS-02', 'ISS-03'] : ['ISS-03']).map((issue_id) => ({ issue_id, stance: 'agree', option_id: id === 'LENS-FINANCE' && issue_id === 'ISS-03' ? 'O2' : 'O1', reason: '답변 내용이 분명해진다', gain: 'g', concession: 'c' })) })));
  say(2); openFinalRound(made); say(3);
  assert.throws(() => issueQuestions(made, {}, 'run-3'), /recommend for ISS-03.*bundle_why/s);
  const recommend = ['ISS-01', 'ISS-02', 'ISS-03'].map((issue_id) => ({ issue_id, option_id: 'O1', why: 'INT-02에 맞는다' }));
  const asked = issueQuestions(made, { recommend, bundle_why: 'INT-02에 맞는다' }, 'run-3');
  assert.deepEqual(asked.map((item) => item.question_id), ['run-3:1', 'run-3:2']);
  assert.match(asked[1].title, /^\[제안: 리드 개발자\(LENS-TECH\)\] ISS-03/);
  assert.match(asked[1].options[1].consequence, /재무 담당 동의: 답변 내용이/);
  assert.doesNotThrow(() => assertQuestionContext(asked, { skill: 'discover' }));
  const check = (questions) => checkDiscussion({ ledger: made, analysis: renderSections(made), status: 'action_required', questions }).map((item) => item.code);
  assert.deepEqual([check(asked), check(issueQuestions(made, { recommend, individually: true }, 'run-3'))], [[], []]);
  const directory = mkdtempSync(join(tmpdir(), 'issue-questions-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const own = { title: 'OPEN-01 이용 조건', question_id: 'run-3:2', options: [{ id: 'a', excludes: [{ question: 1, option: 'b' }] }] };
  const text = JSON.stringify({ code: 'USER_DECISION_REQUIRED', result: { questions: [{ title: 'ISS-03 옮겨 적음' }, own] } });
  assert.equal(withIssueQuestions(text, directory, 'run-3'), text, 'nothing is added before ask');
  writeFileSync(join(directory, 'issue-questions.json'), JSON.stringify(asked));
  const sent = JSON.parse(withIssueQuestions(text, directory, 'run-3')).result.questions;
  assert.deepEqual(sent.map((item) => item.question_id), ['run-3:1', 'run-3:2', 'run-3:3']);
  assert.deepEqual([sent[2].title, sent[2].options[0].excludes[0].question], ['OPEN-01 이용 조건', 3]);
});

test('a slip in an addition or in one position never costs a role its whole view', () => {
  const ledger = started();
  for (const role of ROLES4) recordReply(ledger, role, 1, { opinions: opinions(ledger), proposals: role === 'LENS-FINANCE' ? [proposal('월 한도에 닿으면 멈춘다')] : [] });
  const made = setIssues(ledger, { issues: [issue('ISS-01', ['LENS-FINANCE-1']), issue('ISS-02', [])] });
  assert.equal(roundInput(made, 'LENS-FINANCE', 2).issues[0].proposed[0].proposal_id, 'LENS-FINANCE-1');
  const at = (issue_id, option_id = 'O1') => ({ issue_id, stance: 'agree', option_id, reason: 'r' });
  // The role numbers its own proposal its own way, and the issue leaves a point of it open.
  recordReply(made, 'LENS-FINANCE', 2, { summary: 's', positions: [at('ISS-01'), at('ISS-02')], objections: [{ proposal_id: 'P-LENS-FINANCE-01', reason: '닿은 뒤를 정하지 않았다' }] });
  assert.deepEqual(objected(made), [{ proposal_id: 'LENS-FINANCE-1', reason: '닿은 뒤를 정하지 않았다' }]);
  const slip = { summary: 's', positions: [at('ISS-01'), at('ISS-02', 'O9')] };
  assert.equal(recordReply(made, 'LENS-TECH', 2, slip).status, 'retry');
  const kept = recordReply(made, 'LENS-TECH', 2, slip);
  assert.deepEqual([kept.status, kept.not_read.length, made.replies.at(-1).positions.map((p) => p.issue_id)], ['recorded', 2, ['ISS-01']]);
  recordReply(made, 'LENS-DOMAIN', 2, '읽을 수 없음');
  assert.equal(recordReply(made, 'LENS-DOMAIN', 2, '읽을 수 없음').status, 'absent');
  recordReply(made, 'LENS-SECURITY', 2, { summary: 's', positions: [at('ISS-01'), at('ISS-02')] });
  const added = addIssues(made, { issues: [issue('ISS-03', ['LENS-FINANCE-1'])] });
  assert.deepEqual(objected(added), []);
});

test('what the user confirmed once is not asked again; a new or changed item is', () => {
  const first = confirmIntent(started('환불 기능', null), { source: 'run-1:1' });
  const again = (items, previous = first) => startDiscussion(previous, { request: '환불 기능', ideas: first.ideas, topics_left_out: [], intent: { items } }, { restart: true });
  const same = again([]);
  assert.equal(same.intent.items.length, first.intent.items.length, 'code carries the items');
  assert.deepEqual([intentConfirmed(same), toConfirm(same)], [false, []]);
  assert.match(checkDiscussion({ ledger: same, analysis: renderSections(same), status: 'action_required', questions: [] }).map((item) => item.code).join(), /INTENT_ASKED_AGAIN/);
  const inputs = [{ input: 'feedback', words: '다시 토의해' }];
  assert.throws(() => confirmIntent(same, { source: 'earlier' }, { inputs }), /다시 토의해/, 'an instruction is still placed');
  const done = confirmIntent(same, { source: 'earlier', handled: [{ input: 'feedback', why: '의도는 그대로다' }] }, { inputs, sources: ['run-2:feedback'] });
  assert.equal(done.intent.confirmed_by, 'run-1:1');
  const changed = again([{ ...first.intent.items[1], text: '누구나 환불한다' }, { id: 'INT-09', kind: 'must', text: '기록을 남긴다', source: '요청' }], same);
  assert.deepEqual(toConfirm(changed), ['INT-02', 'INT-09']);
  assert.throws(() => confirmIntent(changed, { source: 'earlier' }), /ask about INT-02, INT-09/);
  assert.deepEqual(toConfirm(started('환불 기능', null)).length, first.intent.items.length);
});

test('code sets right a concern that is none and an idea the issue forgot to name', () => {
  const ledger = started();
  for (const role of ROLES4) recordReply(ledger, role, 1, { opinions: opinions(ledger, role === 'LENS-FINANCE' ? 'concern' : 'support'), proposals: [] });
  const [made] = setIssues(ledger, { issues: [{ ...issue('ISS-01', []), ideas: [], concerns: ['LENS-FINANCE:IDEA-01', 'LENS-TECH:IDEA-01'] }] }).issues;
  assert.deepEqual([made.ideas, made.concerns], [['IDEA-01'], ['LENS-FINANCE:IDEA-01']]);
});
