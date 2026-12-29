import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addIssues, checkInput, collectReplies, confirmIntent, intentConfirmed, objected, openFinalRound, openRounds, recordReply, renderSections, roundInput, setIssues, startDiscussion, validateIntent, writeSections } from '../.harness/src/stakeholders/discussion.mjs';
import { unconfirmedIntentDecision } from '../.harness/src/stakeholders/start-guard.mjs';
import { refreshDiscussionSections } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import { declaredAnswers } from '../.harness/src/workflow/answer-text.mjs';
import { ownSectionErrors } from '../.harness/src/workflow/output-schema.mjs';
import { INTENT, started, views } from './support/discussion.mjs';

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
  assert.deepEqual(checkInput(done).user_answers, inputs, 'the independent check sees the words too');
  done.proposals['LENS-TECH'] = [];
  const again = { source: 'run-1:1', changes: [{ id: 'INT-02', text: '고침' }] };
  assert.throws(() => confirmIntent(done, again), /restart/);
  assert.deepEqual(confirmIntent(done, again, { restart: true }).proposals, {});
});

const proposal = (statement) => ({ statement, intent_id: 'INT-02', features: ['환불 기능'], reason: '이유', options: [] });
const seen = (id) => (id === 'LENS-DOMAIN' ? { features: views(started()) } : {});
const issue = (id, proposals) => ({ issue_id: id, name: id, question: '무엇?', intent_ids: ['INT-02'], proposals, options: ['O1', 'O2'].map((option_id) => ({ option_id, statement: option_id, gain: 'g', cost: 'c', risk: 'r' })) });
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
  assert.equal(collectReplies(made, 2, [stop('LENS-TECH', { round: 2, ...agree, objections: [{ proposal_id: 'LENS-SECURITY-1', reason: 'x' }] })]).results['LENS-TECH'].status, 'retry', 'only its own proposal');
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

test('a goal says what gets better, and a feature that falls short of it must be discussed', () => {
  assert.match(validateIntent({ items: INTENT.map(({ measure, ...item }) => item) }).join(), /what gets better/);
  const start = (features, topics_left_out = [{ topic: '문맥 압축', source: '자료 10장', why: '이번에는 뺀다' }]) => startDiscussion(null, { request: '검색 개선', features, topics_left_out, intent: { items: INTENT, confirmed_by: 'e:1' } });
  assert.throws(() => start([{ name: '검색' }]), /settled must list/);
  assert.throws(() => start([{ name: '검색', settled: [] }], null), /topics_left_out/);
  const ledger = start([{ name: '검색', settled: [{ rule: 'INV-65', text: '두 검색을 합친다' }] }, { name: '평가', settled: [] }]);
  const say = (features, proposals) => recordReply(structuredClone(ledger), 'LENS-DOMAIN', 1, { features, proposals });
  const view = (name, enough) => ({ name, enough, why: '이유' });
  assert.match(say([view('검색', true)], []).problems.join(), /whether its settled rules reach the goal/);
  assert.match(say([view('검색', true), view('평가', true)], []).problems.join(), /nothing is settled yet/);
  assert.match(say([view('검색', false), view('평가', false)], [{ ...proposal('지표를 정한다'), features: ['평가'] }]).problems.join(), /검색: not enough needs a proposal/);
  assert.match(say([view('검색', true)], [{ ...proposal('x'), features: ['결제'] }]).problems.join(), /must name the requested features/);
  const proposals = [{ ...proposal('예외 조항도 찾는다'), features: ['검색'] }, { ...proposal('지표를 정한다'), features: ['평가'] }];
  assert.equal(recordReply(ledger, 'LENS-DOMAIN', 1, { features: [view('검색', false), view('평가', false)], proposals }).status, 'recorded');
  for (const id of ROLES4.slice(1)) recordReply(ledger, id, 1, { proposals: [] });
  assert.throws(() => setIssues(ledger, { issues: [issue('ISS-01', ['LENS-DOMAIN-2'])], not_discussed: [{ proposal_id: 'LENS-DOMAIN-1', why: '정했다', settled_by: 'INV-65' }] }), /검색: a role says/);
  const text = renderSections(setIssues(ledger, { issues: [issue('ISS-01', ['LENS-DOMAIN-1']), issue('ISS-02', ['LENS-DOMAIN-2'])] }));
  assert.match(text, /\| 검색 \| INV-65 두 검색을 합친다 \| 비즈니스 도메인 전문가: 부족 — 이유 \| ISS-01 \|/);
  assert.match(text, /넣지 않은 주제\n\n- 문맥 압축 \(자료 10장\) — 이번에는 뺀다/);
});
