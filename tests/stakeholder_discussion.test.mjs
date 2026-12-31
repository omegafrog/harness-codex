import test from 'node:test';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  openIdeas,
  discussAgain,
  ROLE_IDS, acceptDifferences, decisionLines, checkDiscussion, classifyIssue, openFinalRound, openRounds, questionPlan, recordCheck, recordDecisions, recordReply, rejectionsUsed, renderSections, roundInput, setIssues, startDiscussion, validateIntent, writeSections,
} from '../.harness/src/stakeholders/discussion.mjs';
import { evaluateStakeholderAnalysisGate } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import { INTENT, opinions, quietDiscussion, reflected, started, withDiscussion } from './support/discussion.mjs';

const run = promisify(execFile);
const [DOMAIN, TECH, SECURITY, FINANCE] = ROLE_IDS;
const proposal = (extra = {}) => ({ statement: '환불은 하루 안에 끝난다', reason: '이유', intent_id: 'INT-01', ideas: ['IDEA-01'], options: [], ...extra });
const OPINIONS = opinions(started());
const IDEAS = [{ name: '환불 기능', source: '요청 원문', offered: false, settled: [] }];
const option = (option_id) => ({ option_id, label: `${option_id} 안`, example: `환불 한 건에 ${option_id}`, statement: `${option_id} 규칙`, gain: `${option_id}가 빠르다`, cost: '비싸다', risk: '실수' });
const issue = (n, proposals) => ({ issue_id: `ISS-0${n}`, name: `쟁점 ${n}`, question: `물음 ${n}`, intent_ids: ['INT-01'], ideas: ['IDEA-01'], proposals, options: [option('O1'), option('O2')] });
const agree = (option_id = 'O1', extra = {}) => ({ stance: 'agree', option_id, reason: '이유', gain: '얻음', concession: '양보', ...extra });
const reject = (extra = {}) => ({ stance: 'reject', option_id: 'O1', reason: '이유', harm: '피해', release: '조건', ...extra });
const none = { stance: 'none', reason: '맡은 일이 아니다' };

function ledgerWith(count) {
  const ledger = started();
  recordReply(ledger, DOMAIN, 1, { opinions: OPINIONS, proposals: Array.from({ length: Math.min(count, 5) }, () => proposal()) });
  for (const id of [TECH, SECURITY, FINANCE]) assert.equal(recordReply(ledger, id, 1, { opinions: OPINIONS, proposals: [] }).status, 'recorded');
  return setIssues(ledger, { issues: Array.from({ length: count }, (_, i) => issue(i + 1, [`${DOMAIN}-${i + 1}`])) });
}
const answer = (ledger, id, round, positions) => recordReply(ledger, id, round, { summary: `${id} 요약`, positions: Object.entries(positions).map(([issue_id, p]) => ({ issue_id, ...p })) });
const all = (ledger, round, make) => { for (const id of ROLE_IDS) { const out = answer(ledger, id, round, make(id)); assert.equal(out.status, 'recorded', JSON.stringify(out.problems)); } };

test('the intent needs every kind, and an unknown item cannot be confirmed', () => {
  assert.deepEqual(validateIntent({ items: INTENT }), []);
  assert.match(validateIntent({ items: INTENT.slice(0, 4) }).join(), /no budget/);
  const unknown = INTENT.map((item) => (item.kind === 'budget' ? { id: item.id, kind: 'budget', text: '한 달 비용 상한', unknown: true } : item));
  assert.deepEqual(validateIntent({ items: unknown }), []);
  assert.match(validateIntent({ items: unknown, confirmed_by: 'e:1' }).join(), /still unknown/);
  assert.throws(() => roundInput(started('x', null), DOMAIN, 1), /confirmation of the intent is not recorded/);
});

test('a changed intent restarts the discussion only on purpose', () => {
  const ledger = ledgerWith(1);
  const changed = { request: 'x', ideas: IDEAS, topics_left_out: [], intent: { items: INTENT.map((item) => ({ ...item, text: `${item.text}!` })) } };
  assert.throws(() => startDiscussion(ledger, changed), /restart/);
  assert.deepEqual(startDiscussion(ledger, changed, { restart: true }).issues, []);
  assert.equal(startDiscussion(ledger, { request: 'x', ideas: IDEAS, topics_left_out: [], intent: ledger.intent }).issues.length, 1);
});

test('proposals are limited, tied to the intent, and additions are set apart', () => {
  const ledger = started();
  assert.match(recordReply(ledger, TECH, 1, { opinions: OPINIONS, proposals: Array(6).fill(proposal()) }).problems.join(), /at most 5/);
  const saved = recordReply(ledger, TECH, 1, { opinions: OPINIONS, proposals: [proposal(), proposal({ intent_id: null, statement: '쿠폰도 준다' })] });
  assert.deepEqual([saved.proposals.length, saved.extras], [1, 1]);
  assert.match(recordReply(ledger, SECURITY, 1, { opinions: OPINIONS, proposals: [proposal({ standard: { name: 'ASVS', url: 'blog' } })] }).problems.join(), /official source/);
  assert.match(recordReply(ledger, FINANCE, 1, { opinions: OPINIONS, proposals: [proposal({ intent_id: 'INT-99' })] }).problems.join(), /unknown intent_id/);
  assert.equal(recordReply(ledger, FINANCE, 1, 'not json').status, 'absent');
});

test('no proposal is lost when the issues are formed, and there are at most ten', () => {
  const ledger = started();
  recordReply(ledger, DOMAIN, 1, { opinions: OPINIONS, proposals: [proposal(), proposal()] });
  assert.throws(() => setIssues(ledger, { issues: [] }), /LENS-TECH, LENS-SECURITY, LENS-FINANCE: round 1/);
  for (const id of [TECH, SECURITY, FINANCE]) recordReply(ledger, id, 1, { opinions: OPINIONS, proposals: [] });
  assert.throws(() => setIssues(ledger, { issues: [issue(1, ['LENS-DOMAIN-1'])] }), /LENS-DOMAIN-2: put each proposal/);
  const done = setIssues(ledger, { issues: [issue(1, ['LENS-DOMAIN-1'])], not_discussed: [{ proposal_id: 'LENS-DOMAIN-2', why: '이미 정했다', settled_by: 'INV-02' }] });
  assert.match(renderSections(done), /이미 정했다 \(이미 결정: INV-02\)/);
  assert.throws(() => setIssues(ledger, { issues: Array.from({ length: 11 }, (_, i) => issue(i, ['LENS-DOMAIN-1'])) }), /at most 10/);
});

test('each role has three rejections for the whole discussion, and withdrawing one does not return it', () => {
  const ledger = ledgerWith(4);
  const four = Object.fromEntries([1, 2, 3, 4].map((n) => [`ISS-0${n}`, reject()]));
  const refused = answer(ledger, FINANCE, 2, four);
  assert.equal(refused.status, 'retry');
  assert.match(refused.problems.join(), /4 new rejections but 3 left/);
  assert.equal(answer(ledger, FINANCE, 2, { ...four, 'ISS-04': agree() }).status, 'recorded');
  for (const id of [DOMAIN, TECH, SECURITY]) answer(ledger, id, 2, Object.fromEntries([1, 2, 3, 4].map((n) => [`ISS-0${n}`, agree(n === 4 && id === TECH ? 'O2' : 'O1')])));
  openFinalRound(ledger);
  assert.equal(roundInput(ledger, FINANCE, 3).rejections_left, 0);
  const last = { 'ISS-01': agree(), 'ISS-02': reject(), 'ISS-03': reject() };
  assert.match(answer(ledger, FINANCE, 3, { ...last, 'ISS-04': reject() }).problems.join(), /1 new rejections but 0 left/);
  assert.equal(answer(ledger, FINANCE, 3, { ...last, 'ISS-04': agree() }).status, 'recorded');
  assert.equal(rejectionsUsed(ledger, FINANCE).length, 3);
});

test('a rejection needs harm and release, and only security may cite a mandatory standard without spending one', () => {
  const ledger = ledgerWith(1);
  const mandatory = { name: '개인정보 보호법', clause: '제29조', url: 'https://www.law.go.kr/x' };
  assert.match(answer(ledger, TECH, 2, { 'ISS-01': { stance: 'reject', reason: 'r' } }).problems.join(), /harm.*release/s);
  assert.match(answer(ledger, DOMAIN, 2, { 'ISS-01': reject({ mandatory }) }).problems.join(), /only LENS-SECURITY/);
  assert.match(answer(ledger, SECURITY, 2, { 'ISS-01': reject({ mandatory: { ...mandatory, url: '' } }) }).problems.join(), /official text/);
  assert.equal(answer(ledger, SECURITY, 2, { 'ISS-01': reject({ mandatory }) }).rejections_used, 0);
  assert.equal(classifyIssue(ledger, ledger.issues[0]), 'mandatory');
});

test('only unsettled issues get a final round, with each amendment as an option in its author\'s words', () => {
  const ledger = ledgerWith(2);
  assert.throws(() => openFinalRound(ledger), /round 2/);
  all(ledger, 2, (id) => ({ 'ISS-01': id === FINANCE ? none : agree(), 'ISS-02': id === TECH ? { stance: 'amend', option_id: 'O1', reason: 'r', amended_statement: '이틀 안에 끝난다' } : id === SECURITY ? none : agree() }));
  assert.deepEqual(openRounds(ledger), [`${DOMAIN}: 3라운드`, `${TECH}: 3라운드`, `${FINANCE}: 3라운드`]);
  openFinalRound(openFinalRound(ledger));
  assert.deepEqual(ledger.issues[1].options.map((o) => o.statement), ['O1 규칙', 'O2 규칙', '이틀 안에 끝난다']);
  assert.deepEqual(roundInput(ledger, SECURITY, 3).issues, [], 'a role without an opinion is not run again');
  const input = roundInput(ledger, DOMAIN, 3);
  assert.deepEqual([input.issues.length, input.issues[0].round2.length], [1, 3]);
  assert.match(answer(ledger, DOMAIN, 3, { 'ISS-02': { stance: 'agree', option_id: 'O3', reason: 'r' } }).problems.join(), /gain.*concession/s);
  for (const id of [DOMAIN, TECH, FINANCE]) answer(ledger, id, 3, { 'ISS-02': agree('O3') });
  assert.deepEqual([openRounds(ledger), ledger.issues.map((item) => classifyIssue(ledger, item))], [[], ['agreed', 'agreed']]);
});

test('the document shows decisions, each role\'s final position and the user\'s value, and keeps the rest', () => {
  const ledger = ledgerWith(1);
  all(ledger, 2, (id) => ({ 'ISS-01': id === FINANCE ? reject() : agree() }));
  openFinalRound(ledger);
  all(ledger, 3, (id) => ({ 'ISS-01': id === FINANCE ? reject() : agree() }));
  recordDecisions(ledger, [{ issue_id: 'ISS-01', option_id: 'O2', text: '이틀로 해', source: 'e2:1' }]);
  const text = writeSections('# 제목\n\n- 상태: 확정\n\n## 요청과 범위\n\n본문\n', ledger);
  assert.match(text, /\*\*결정\*\*: O2 O2 규칙 — 사용자 문구: "이틀로 해"/);
  assert.match(text, /### 재무 담당\n\n\*\*최종 입장\*\*: LENS-FINANCE 요약\n\n- 거부 사용: 1\/3회\n- ISS-01 쟁점 1: \*\*거부 O1\*\* — 이유\n  - 예상 피해: 피해\n  - 거부를 푸는 조건: 조건\n  - 사용자 결정: O2/);
  assert.match(text, /## 요청과 범위\n\n본문\n$/);
  assert.equal(writeSections(text, ledger), text);
  assert.match(text, /- 상태: 결정 대기/, 'the state is the record\'s, not the author\'s: the intent check is still to come');
  assert.match(text, /- 고르지 않은 안: O1 /);
  assert.deepEqual(decisionLines(ledger), ['- ISS-01 쟁점 1: O2 규칙']);
  // The numbered sections of the earlier format: what the user settled stays, the replaced discussion goes.
  const old = writeSections(['# 제목', '', '- 상태: 결정 대기', '', '## 1. 요청 원문', '', '> 원문', '', '## 3. 참여자', '', '| ID | 구분 |', '|---|---|', '| PROP-01 | stakeholder |', '', '### 요청 기능', '', '| 요청 기능 | 요청 문구 |', '|---|---|', '| 환불 | "환불" |', '', '## 4. 후보 요구사항', '', '| CAND | 내용 | 결정 |', '|---|---|---|', '| CAND-01 | 출처 숨김 | 채택 |', '| CAND-02 | 채택하지 않은 안 | 제외 |', '', '## 5. 충돌', '', '없음', ''].join('\n'), ledger);
  assert.match(old, /> 원문[\s\S]*LENS-FINANCE \| 토의 역할[\s\S]*\| 환불 \| "환불" \|[\s\S]*### 앞서 채택한 규칙[\s\S]*출처 숨김/);
  assert.doesNotMatch(old, /PROP-01|채택하지 않은 안|## 5\. 충돌/);
  assert.equal(writeSections(old, ledger), old);
});

const codes = (options) => checkDiscussion(options).map((item) => item.code);
const ask = (...titles) => titles.map((title) => ({ title }));

test('the gate asks for the intent first, then one question per disputed issue and one for the agreed ones', () => {
  const first = started('x', null);
  const at = (ledger, status, questions) => codes({ ledger, analysis: renderSections(ledger), status, questions });
  assert.deepEqual(at(first, 'action_required', ask('의도 확인')), []);
  assert.deepEqual(at(first, 'action_required', ask('ISS-01')), ['QUESTION_MISSING']);
  assert.deepEqual(at(first, 'completed'), ['INTENT_UNCONFIRMED']);
  const ledger = ledgerWith(3);
  assert.deepEqual(at(ledger, 'action_required', ask('ISS-01')), ['ROUND_MISSING']);
  const positions = (id) => ({ 'ISS-01': agree(), 'ISS-02': agree(), 'ISS-03': agree(id === TECH ? 'O2' : 'O1') });
  all(ledger, 2, positions); openFinalRound(ledger); all(ledger, 3, (id) => ({ 'ISS-03': positions(id)['ISS-03'] }));
  assert.deepEqual([questionPlan(ledger).bundle.length, questionPlan(ledger).individual[0].class], [2, '선택 갈림']);
  assert.deepEqual(at(ledger, 'action_required', ask('ISS-01, ISS-02 묶음', 'ISS-03 선택')), []);
  assert.deepEqual(at(ledger, 'action_required', ask('ISS-01, ISS-02, ISS-03')), ['QUESTION_MISSING']);
});

test('completion needs the user\'s decision, an unchanged document and an intent check without drift', () => {
  const ledger = ledgerWith(1);
  all(ledger, 2, () => ({ 'ISS-01': agree() }));
  const recorded = (id) => ({ 'fixture-intent:1': { answer: '맞음' }, 'e2:1': { answer: 'O1', question: { title: 'ISS-01 묶음' } }, 'e2:2': { answer: 'x', question: { title: '다른 질문' } } })[id] ?? null;
  const done = (analysis = renderSections(ledger)) => codes({ ledger, analysis, status: 'completed', recorded });
  assert.deepEqual(done(), ['ISSUE_UNDECIDED', 'INTENT_CHECK_MISSING']);
  recordDecisions(ledger, [{ issue_id: 'ISS-01', option_id: 'O1', source: 'e2:2' }]);
  assert.ok(done().includes('ISSUE_UNDECIDED'), 'the cited answer must be about the issue');
  recordDecisions(ledger, [{ issue_id: 'ISS-01', option_id: 'O1', source: 'e2:1' }]);
  {
    const detailed = recordDecisions(structuredClone(ledger), [{ issue_id: 'ISS-01', adds: true, text: '회복 실험만 계속한다', source: 'e3:1' }]);
    assert.deepEqual([detailed.issues[0].decision.option_id, detailed.issues[0].decision.source], ['O1', 'e2:1'], 'the decision stays');
    assert.match(decisionLines(detailed)[0], / — 이어서 정한 것: 회복 실험만 계속한다$/);
    assert.match(renderSections(detailed), /이어서 정한 것: 회복 실험만 계속한다[\s\S]*- 출처: e2:1, e3:1/);
    assert.throws(() => recordDecisions(structuredClone(ledger), [{ issue_id: 'ISS-01', adds: true, text: '', source: 'e3:1' }]), /text/);
    // Words put with the wrong decision are taken out, and the part they were about is discussed after all.
    const id = detailed.ideas[0].id, asked = '어떻게 할지 토의해';
    assert.throws(() => recordDecisions(structuredClone(detailed), [{ issue_id: 'ISS-01', drops: 'e9:1' }]), /they are from e3:1/);
    recordDecisions(detailed, [{ issue_id: 'ISS-01', drops: 'e3:1' }]);
    assert.deepEqual(detailed.issues[0].decision.details, []);
    const again = discussAgain(structuredClone(detailed), [{ idea: id, why: asked }]);
    assert.deepEqual([again.issues.length, again.carried.map((issue) => issue.issue_id), openIdeas(again).map((idea) => [idea.id, idea.again])], [0, ['ISS-01'], [[id, asked]]]);
    assert.deepEqual(roundInput(again, 'LENS-TECH', 1).ideas.map((idea) => idea.id), [id]);
    assert.throws(() => discussAgain(structuredClone(detailed), [{ idea: 'IDEA-99' }]), /unknown idea IDEA-99[\s\S]*needs why/);
    const waiting = (ideas) => ({ ...structuredClone(detailed), issues: [{ ...detailed.issues[0], ideas, decision: null }] });
    assert.throws(() => discussAgain(waiting([id, 'IDEA-77']), [{ idea: id, why: asked }]), /ISS-01 would be lost/);
    assert.deepEqual(discussAgain(waiting([id]), [{ idea: id, why: asked }]).carried, [], 'the user sent this issue back');
    assert.throws(() => recordDecisions({ ...structuredClone(ledger), interview: { answers: [] } }, [{ issue_id: 'ISS-01', adds: true, text: '새 요구', source: 'e3:1' }]), /the interview is open/);
    // The user changes a decided rule, also one carried from an earlier discussion: the new wording replaces the old one.
    const carried = { ...structuredClone(ledger), carried: [{ ...structuredClone(ledger.issues[0]), issue_id: 'ISS-09' }] };
    recordDecisions(carried, [{ issue_id: 'ISS-09', rule: '보류는 정답률에서 뺀다.', text: '따로만 보기', source: 'e4:feedback' }]);
    assert.match(decisionLines(carried)[0], /ISS-09 .*: 보류는 정답률에서 뺀다/);
    assert.match(renderSections(carried), /보류는 정답률에서 뺀다/);
    assert.throws(() => recordDecisions(structuredClone(ledger), [{ issue_id: 'ISS-01', rule: '규칙', source: 'e4:feedback' }]), /text is required/);
    assert.throws(() => recordDecisions(structuredClone(ledger), undefined), /decisions is empty/);
  }
  assert.equal(recordCheck(ledger, { checks: reflected(ledger).slice(1) }).status, 'retry');
  recordCheck(ledger, { checks: reflected(ledger).map((item, i) => (i ? item : { ...item, result: 'weakened', what: '하루가 이틀이 됐다' })) });
  assert.deepEqual(done(), [], 'a decision that limits an intent item is the newer word of the user');
  assert.equal(recordCheck(ledger, { checks: reflected(ledger).map((item, i) => (i ? item : { ...item, result: 'conflict', what: '환불을 없앴다' })) }).open.length, 1);
  assert.deepEqual(done(), ['INTENT_DRIFT']);
  acceptDifferences(ledger, { 'INT-01': 'e2:1' });
  assert.deepEqual(done(), []);
  assert.deepEqual(done(renderSections(ledger).replace('**동의 O1**', '**거부 O1**')), ['DISCUSSION_STALE']);
  assert.deepEqual(codes({ analysis: '# x', status: 'completed', required: true }), ['DISCUSSION_MISSING']);
  assert.deepEqual(codes({ analysis: renderSections(ledger), status: 'completed', required: true, published: true }), [], 'a committed document stays valid without its ledger');
});

test('the command writes role inputs, keeps parallel replies and updates the document', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'discussion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = new URL('../.harness/scripts/harness-stakeholder-discussion.mjs', import.meta.url).pathname;
  const ledger = join(root, 'runtime/stakeholders/p/discussion.json');
  await mkdir(join(root, 'runtime/executions/e'), { recursive: true });
  await writeFile(join(root, 'runtime/executions/e/answers.json'), JSON.stringify([{ question_id: 'e:1', answer: '맞음 (confirm)' }]));
  const file = async (name, value) => { await writeFile(join(root, name), JSON.stringify(value)); return join(root, name); };
  const cli = async (...args) => JSON.parse((await run(process.execPath, [script, args[0], '--ledger', ledger, ...args.slice(1)])).stdout);
  await cli('start', '--root', root, '--input', await file('start.json', { request: '환불', specs: [], ideas: IDEAS, topics_left_out: [], intent: { items: INTENT } }));
  await assert.rejects(cli('confirm', '--execution-id', 'e', '--input', await file('confirm.json', { source: 'e:1' })), /asked first/, 'no role speaks before the user was asked');
  const settled = [{ rule: 'INV-01', text: '승인자만 환불한다' }];
  await cli('interview', '--execution-id', 'e', '--input', await file('talk.json', { moments: ['신청한다', '기다린다', '돈을 받는다'].map((name, index) => ({ id: `M-0${index + 1}`, name, state: 'keep', text: '지금처럼', settled })) }));
  const [asked] = JSON.parse(await readFile(join(root, 'runtime/executions/e/issue-questions.json'), 'utf8'));
  assert.match(asked.title, /의도 확인/);
  await cli('confirm', '--execution-id', 'e', '--input', await file('confirm.json', { source: 'e:1' }));
  const { inputs } = await cli('input', '--round', '1');
  assert.deepEqual(Object.keys(inputs), ROLE_IDS);
  assert.match(JSON.parse(await readFile(inputs[FINANCE], 'utf8')).persona_card, /재무 담당/);
  const reply = await file('reply.json', { opinions: OPINIONS, proposals: [proposal()] });
  await Promise.all(ROLE_IDS.map((id) => cli('reply', '--round', '1', '--persona', id, '--reply', reply)));
  assert.equal(Object.keys(JSON.parse(await readFile(ledger, 'utf8')).proposals).length, 4);
  await cli('issues', '--input', await file('issues.json', { issues: [issue(1, ROLE_IDS.map((id) => `${id}-1`))] }));
  await cli('write', '--document', join(root, 'doc.md'));
  assert.match(await readFile(join(root, 'doc.md'), 'utf8'), /### ISS-01 쟁점 1/);
  // With every issue decided, plan says so, and only a run the user started to discuss again may clear the decisions.
  const decided = JSON.parse(await readFile(ledger, 'utf8'));
  decided.issues[0].decision = { option_id: 'O1', source: 'e:1' };
  await writeFile(ledger, JSON.stringify(decided));
  assert.equal((await cli('plan')).decided[0].issue_id, 'ISS-01');
  const restart = ['start', '--root', root, '--input', join(root, 'start.json'), '--restart', 'true'];
  await assert.rejects(cli(...restart), /already decided/);
  for (const [id, context] of [['retry', {}], ['again', { user_revision: true }]]) {
    await mkdir(join(root, '.io/runtime/executions', id), { recursive: true });
    await writeExecutionInput(root, { schema_version: 1, execution_id: id, skill: 'discover', scope: '환불', input_refs: [], context }, 'p');
  }
  await assert.rejects(cli(...restart, '--execution-id', 'retry'), /already decided/);
  await mkdir(join(root, 'runtime/executions/again'), { recursive: true });
  await writeFile(join(root, 'runtime/executions/again/feedback.json'), JSON.stringify({ inbound: RERUN_FEEDBACK }));
  await assert.rejects(cli(...restart, '--execution-id', 'again'), /already decided/, 'a plain rerun discusses nothing again');
  await writeFile(join(root, 'runtime/executions/again/feedback.json'), JSON.stringify({ inbound: '다시 토의해' }));
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).issues.length, 1, 'nothing was cleared');
  assert.equal((await cli(...restart, '--execution-id', 'again')).decided_before.length, 1);
  await writeFile(ledger, JSON.stringify(decided));
  // The intent check is the checker's own final message: an answer from before the input, or none, is not recorded.
  const checker = (id, at) => ['SubagentStart', 'SubagentStop'].map((event) => JSON.stringify({ event, agent_id: id, agent_type: 'stakeholder_persona', recorded_at: at, ...(event === 'SubagentStop' ? { result: JSON.stringify({ checks: INTENT.map(({ id: intent_id }) => ({ intent_id, result: 'reflected', by: [], what: null })) }) } : {}) })).join('\n');
  const log = join(root, 'runtime/executions/e/subagents.jsonl');
  await cli('check-input');
  await writeFile(log, `${checker('old', '2020-01-01T00:00:00Z')}\n`);
  await assert.rejects(cli('check', '--execution-id', 'e', '--wait', '0'), /No answer of an intent checker/);
  await writeFile(log, `${checker('old', '2020-01-01T00:00:00Z')}\n${checker('new', '2999-01-01T00:00:00Z')}\n`);
  assert.deepEqual(await cli('check', '--execution-id', 'e', '--wait', '0'), { status: 'recorded', open: [] });
});

test('the stage gate reads the recorded discussion of its plan set', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'discussion-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run('git', ['init', '-q', root]);
  const planSetId = '20260101-refund', session = join(root, '.io'), path = join(root, 'docs/specs', planSetId, 'stakeholder-analysis.md');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(path, '..'), { recursive: true });
  const document = '# 결과\n\n## 요청과 범위\n\n| ID | 구분 | 역할 |\n|---|---|---|\n| REQUESTER | 요청자 | 요청자 |\n\n| 요청 기능 | 요청 문구 | 결정 |\n|---|---|---|\n| 환불 | "환불 기능" | 확정 |\n\n| ID | 구분 | 사실 | 바뀌는 동작 | 처리 | 근거 |\n|---|---|---|---|---|---|\n| OPEN-01 | 이용 조건 | 누가 | 권한 | 확정 | 요청 원문 "환불 기능" |\n';
  const gate = async (status = 'completed') => (await evaluateStakeholderAnalysisGate({ root, input: { skill: 'discover', scope: '환불 기능', session_directory: session, context: { plan_set_id: planSetId } }, envelope: { status, result: { questions: [] } } })).errors.map((item) => item.code);
  await writeFile(path, document);
  assert.deepEqual(await gate(), ['DISCUSSION_MISSING']);
  await writeFile(path, withDiscussion(session, planSetId, document, quietDiscussion('환불 기능')));
  assert.deepEqual(await gate(), []);
});
