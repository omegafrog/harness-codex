import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  classify, classifyIssue, questionPlan, recordReply, renderTables, roundInput, saveApprovedCards, unsettledIssues, validateReflection, validateReply,
} from '../.harness/src/stakeholders/discussion.mjs';
import { commitWorkflowDocuments } from '../.harness/src/workflow/stage-commit.mjs';
import { evaluateRequirementsDocumentGate } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { checkStakeholderAnalysis, evaluateStakeholderAnalysisGate } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import './support/trusted-codex-home.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { withDecisionContext } from './support/decision-question.mjs';

const run = promisify(execFile);
const card = (id) => ({ id, kind: 'person', role: `role ${id}`, goals: ['close the order fast'], authority: 'approves refunds', knowledge_boundary: ['tax law'], pain_points: [], constraints: [], vocabulary: [], evidence: [] });
const ids = ['SH-01', 'SH-02', 'SH-03', 'SH-04'];
const issue = (issue_id) => ({ issue_id, topic_kind: 'rule', anchor: 'refund an order', question: `question ${issue_id}`,
  options: ['O1', 'O2'].map((option_id) => ({ option_id, statement: `${option_id} of ${issue_id}`, proposers: ['SH-01'], reasons: ['because'] })) });
const ledger = (issues) => ({ participants: ids.map((persona_id) => ({ persona_id, card: card(persona_id) })), issues: issues.map(issue), replies: [] });
const goals = { field: 'goals', quote: 'close the order' };
const pos = (stance, option_id = null, extra = {}) => ({ stance, option_id, reason: 'why', basis: stance === 'oppose' ? goals : null, condition: null, amended_statement: null, ...extra });
const yes = (o = 'O1', extra) => pos('support', o, extra);
const reply = (book, persona, round, byIssue) => {
  const input = roundInput(book, persona, round);
  return recordReply(book, input, JSON.stringify({ persona_id: persona, round, positions: input.issues.map((i) => ({ issue_id: i.issue_id, ...byIssue[i.issue_id] })) }));
};
const key = (positions, extra) => classify({ positions: positions.map((p, i) => ({ persona_id: ids[i], ...p })), ...extra }).key;

test('every outcome class is computed from declared positions', () => {
  assert.equal(key([yes(), pos('accept', 'O1')]), 'unanimous');
  assert.equal(key([yes(), yes(), pos('abstain')]), 'unanimous');
  assert.equal(key([yes(), yes('O1', { condition: 'only within 7 days', basis: goals })]), 'conditional');
  assert.equal(key([yes(), yes(), yes('O2')]), 'partial');
  assert.equal(key([yes(), yes(), pos('oppose', 'O1')]), 'partial');
  assert.equal(key([yes(), yes('O2')]), 'split');
  assert.equal(key([yes(), pos('oppose', 'O1')]), 'split');
  assert.equal(key([yes(), pos('abstain')]), 'single');
  assert.equal(key([pos('abstain'), pos('abstain')]), 'unjudged');
  assert.equal(key([yes(), yes()], { options: 0 }), 'constraint');
  assert.equal(key([yes(), yes(), yes(), pos('oppose', 'O1', { basis: { field: 'authority', quote: 'approves refunds' } })]), 'authority');
  assert.equal(key([yes(), yes()], { absent: ['SH-03'] }), 'partial');
  assert.equal(key([yes(), yes('O1', { condition: 'c' })], { absent: ['SH-03'] }), 'partial');
});

test('a condition put to round 3 as an amended option and agreed becomes unanimous', () => {
  const book = ledger(['ISS-01']);
  for (const id of ids) reply(book, id, 2, { 'ISS-01': yes('O1', id === 'SH-02' ? { condition: 'within 7 days', basis: goals, amended_statement: 'refund within 7 days' } : {}) });
  assert.equal(classifyIssue(book, book.issues[0]).key, 'conditional');
  assert.equal(unsettledIssues(book).length, 1);
  book.issues[0].options.push({ option_id: 'O3', statement: 'refund within 7 days', proposers: ['SH-02'], reasons: ['why'], amends_round: 2 });
  assert.equal(roundInput(book, 'SH-01', 3).prior_positions.length, 4);
  for (const id of ids) reply(book, id, 3, { 'ISS-01': yes('O3') });
  assert.equal(classifyIssue(book, book.issues[0]).key, 'unanimous');
});

test('reply contract reports all problems once, then marks the participant absent', () => {
  const book = ledger(['ISS-01', 'ISS-02']);
  const input = roundInput(book, 'SH-01', 2);
  const bad = { persona_id: 'SH-01', round: 2, positions: [{ issue_id: 'ISS-01', stance: 'oppose', option_id: 'O9', reason: '' }, { issue_id: 'ISS-77', stance: 'support' }] };
  const first = recordReply(book, input, bad);
  assert.equal(first.status, 'retry');
  for (const text of ['unknown option_id O9', 'reason is required', 'needs a basis', 'ISS-77', 'ISS-02: position is missing']) assert.ok(first.problems.join('\n').includes(text), text);
  assert.equal(recordReply(book, input, 'not json').status, 'absent');
  assert.deepEqual(book.absent, [{ persona_id: 'SH-01', round: 2, issues: ['ISS-01', 'ISS-02'] }]);
});

test('unambiguous slips are accepted', () => {
  const input = roundInput(ledger(['ISS-01']), 'SH-01', 2);
  const slip = '```json\n{"round":"2","positions":[{"issue_id":"iss-01","stance":"Support ","option_id":"o1","reason":"r","basis":{"field":"goals","quote":"not on the card"},"condition":""}]}\n```';
  const result = validateReply(input, slip);
  assert.equal(result.ok, true, result.problems.join());
  assert.deepEqual([result.reply.positions[0].option_id, result.reply.positions[0].basis, result.reply.positions[0].condition], ['O1', null, null]);
  assert.equal(validateReflection('SH-01', ['ISS-01'], { checks: [{ issue_id: 'ISS-01', result: 'reflected' }] }).ok, true);
  assert.equal(validateReflection('SH-01', ['ISS-01'], { checks: [{ issue_id: 'ISS-01', result: 'distorted' }] }).ok, false);
});

const analysis = (book, approval = '사용자 승인 (Q-1)') => ['| ID | 구분 | 역할 | 실행 | 승인 |', '| --- | --- | --- | --- | --- |', '| REQUESTER | 요청자 | 요청자 | - | - |',
  ...ids.map((id) => `| ${id} | stakeholder | role | 실행 | ${approval} |`), '', renderTables(book)].join('\n');
const discussionCodes = (text, status = 'completed', discussion = null) => checkStakeholderAnalysis({ request: 'x', analysis: text, status, discussion }).errors.map((e) => e.code)
  .filter((code) => ['CLASS_MISMATCH', 'ISSUE_HANDLING', 'ISSUE_MISSING', 'ISSUE_UNDECIDED', 'PARTICIPANT_NOT_APPROVED', 'POSITION_MISSING'].includes(code));

test('gate verifies approval, positions, class and the user decision', () => {
  const book = ledger(['ISS-01', 'ISS-02']);
  for (const id of ids) reply(book, id, 2, { 'ISS-01': yes(), 'ISS-02': yes(id === 'SH-04' ? 'O2' : 'O1') });
  assert.deepEqual(discussionCodes(analysis(book), 'action_required', book), []);
  assert.deepEqual([...new Set(discussionCodes(analysis(book)))], ['ISSUE_UNDECIDED']);
  for (const item of book.issues) Object.assign(item, { decision: 'O1 채택', decision_source: 'Q-2' });
  assert.deepEqual(discussionCodes(analysis(book), 'completed', book), []);
  assert.ok(discussionCodes(analysis(book, '-')).includes('PARTICIPANT_NOT_APPROVED'));
  assert.ok(discussionCodes(analysis(book).replace('일부 합의', '전원 합의')).includes('CLASS_MISMATCH'));
  assert.ok(discussionCodes(analysis(book).replace(/\| ISS-01 \| 2 \| SH-03 .*\n/, '')).includes('POSITION_MISSING'));
  assert.ok(discussionCodes('# old', 'completed', book).includes('ISSUE_MISSING'));
  assert.deepEqual(discussionCodes(analysis(ledger([]), '-')), [], 'analysis without issue tables stays valid');
  assert.equal(questionPlan(book).bundle.length, 1);
  assert.equal(questionPlan(book).individual[0].dissent[0].persona_id, 'SH-04');
});

test('only approved or edited proposals become cards, and declining all is reported', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cards-'));
  const proposals = ['a', 'b', 'c'].map((name) => ({ key: name, card: { ...card('x'), id: undefined, role: `role ${name}` } }));
  const saved = await saveApprovedCards(root, proposals, { a: { action: 'approve' }, b: { action: 'edit', card: { role: 'edited' } }, c: { action: 'remove' } });
  assert.deepEqual(saved.saved.map((s) => s.path), ['docs/domain/stakeholders/SH-01.md', 'docs/domain/stakeholders/SH-02.md']);
  assert.match(await readFile(join(root, saved.saved[1].path), 'utf8'), /edited/);
  assert.equal((await saveApprovedCards(root, proposals.slice(0, 1), { a: { action: 'approve' } })).saved[0].id, 'SH-01');
  assert.equal((await saveApprovedCards(root, proposals, {})).declined_all, true);
});

test('CLI records a reply into the ledger', async () => {
  const root = await mkdtemp(join(tmpdir(), 'discussion-'));
  const [file, answer] = [join(root, 'discussion.json'), join(root, 'reply.json')];
  await writeFile(file, JSON.stringify(ledger(['ISS-01'])));
  await writeFile(answer, JSON.stringify({ positions: [{ issue_id: 'ISS-01', ...yes() }] }));
  const script = new URL('../.harness/scripts/harness-stakeholder-discussion.mjs', import.meta.url).pathname;
  await run(process.execPath, [script, 'reply', '--ledger', file, '--round', '2', '--persona', 'SH-01', '--reply', answer]);
  const { stdout } = await run(process.execPath, [script, 'report', '--ledger', file]);
  assert.match(stdout, /단독 의견/);
});

const full = (book, extra = '') => `${analysis(book)}\n${extra}`;
const gateCodes = (text, options) => checkStakeholderAnalysis({ request: 'x', analysis: text, ...options }).errors.map((e) => e.code)
  .filter((code) => ['CLASS_MISMATCH', 'POSITION_MISSING', 'ROUND3_MISSING', 'DISCUSSION_MISSING', 'QUESTION_MISSING'].includes(code));
const invalid = (book, persona, round) => { const input = roundInput(book, persona, round); recordReply(book, input, 'x'); return recordReply(book, input, 'x'); };

test('absence is per round and only for the issues asked in it', () => {
  const book = ledger(['ISS-01', 'ISS-02']);
  for (const id of ids) reply(book, id, 2, { 'ISS-01': yes(), 'ISS-02': yes(id === 'SH-04' ? 'O2' : 'O1') });
  // One slip in round 2 and one in round 3 are not two failures of one round.
  recordReply(book, roundInput(book, 'SH-02', 2), 'x');
  assert.equal(recordReply(book, roundInput(book, 'SH-02', 3), 'x').status, 'retry');
  for (const id of ids.slice(0, 3)) reply(book, id, 3, { 'ISS-02': yes() });
  assert.equal(invalid(book, 'SH-04', 3).status, 'absent');
  assert.equal(classifyIssue(book, book.issues[0]).key, 'unanimous');
  assert.equal(classifyIssue(book, book.issues[1]).key, 'partial', 'round-2 dissent is kept');
  assert.match(renderTables(book), /\| ISS-02 \| 3 \| SH-04 \| 불참 \|/);
  assert.deepEqual(gateCodes(full(book), { status: 'action_required', discussion: book }), []);
});

test('an unsettled issue needs round 3', () => {
  const book = ledger(['ISS-01']);
  for (const id of ids) reply(book, id, 2, { 'ISS-01': yes(id === 'SH-04' ? 'O2' : 'O1') });
  assert.deepEqual(gateCodes(full(book), { status: 'action_required', discussion: book }), ['ROUND3_MISSING']);
});

test('a skipped discussion needs a stated reason', () => {
  const codes = (text, extra = {}) => gateCodes(text, { status: 'completed', requireDiscussion: true, ...extra });
  assert.deepEqual(codes('# a'), ['DISCUSSION_MISSING']);
  assert.deepEqual(codes('- 토론 생략: high 쟁점 없음'), []);
  assert.deepEqual(codes('- 토론 생략: 참여자 제안 전부 제외'), ['DISCUSSION_MISSING']);
  assert.deepEqual(codes('- 토론 생략: 참여자 제안 전부 제외 (e1:1)', { recorded: () => ({}) }), []);
  const two = `${analysis(ledger([]))}\n- 토론 생략: high 쟁점 없음\n| CAND | 내용 | 결정 |\n|---|---|---|\n| CAND-01 | x | 대기 |`;
  assert.ok(codes(two).includes('DISCUSSION_MISSING'));
  const lensOnly = (reason) => `- 토론 생략: ${reason}\n\n| CAND | 내용 | 결정 |\n|---|---|---|\n| CAND-01 | 핀은 올린 사람만 지운다 | 대기 |`;
  assert.ok(codes(lensOnly('high 쟁점 없음')).includes('DISCUSSION_MISSING'), 'a candidate with no proposed participant cannot skip the discussion');
  assert.ok(!codes(lensOnly('참여자 제안 전부 제외 (e1:1)'), { recorded: () => ({}) }).includes('DISCUSSION_MISSING'));
  assert.ok(codes(lensOnly('참여자 제안 전부 제외 (e1:1)'), { recorded: () => null }).includes('DISCUSSION_MISSING'), 'the cited answer must exist');
  const live = '| ID | 구분 | 역할 | 실행 |\n|---|---|---|---|\n| SH-01 | stakeholder | a | 실행 |';
  assert.deepEqual(gateCodes(live, { status: 'completed' }), [], 'documents written before the discussion stay valid');
});

test('open issues are asked one by one, unanimous ones in one question, and options may contain the separator', () => {
  const book = ledger(['ISS-01', 'ISS-02', 'ISS-03']);
  book.issues[2].options[1].statement = 'keep ; then delete';
  for (const id of ids) reply(book, id, 2, { 'ISS-01': yes(), 'ISS-02': yes(), 'ISS-03': yes(id === 'SH-04' ? 'O2' : 'O1') });
  for (const id of ids) reply(book, id, 3, { 'ISS-03': yes(id === 'SH-04' ? 'O2' : 'O1') });
  const ask = (titles) => gateCodes(full(book), { status: 'action_required', discussion: book, requireDiscussion: true, questionList: titles.map((title) => ({ title })) });
  assert.deepEqual(ask(['ISS-01 ISS-02 묶음 승인', 'ISS-03 선택']), []);
  assert.deepEqual(ask(['ISS-01 묶음 승인', 'ISS-03 선택']), ['QUESTION_MISSING']);
  assert.deepEqual(ask(['ISS-01 ISS-02 ISS-03 묶음']), ['QUESTION_MISSING']);
  assert.deepEqual(ask(['ISS-01 ISS-02 묶음 승인']), ['QUESTION_MISSING']);
});

test('propose, answer, save cards, discuss, ask and complete through the gates and the stage commit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'discussion-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, '.io');
  const planSetId = '20260101-refund';
  const git = (...args) => run('git', ['-C', root, ...args]);
  await git('init', '-q'); await git('config', 'user.name', 't'); await git('config', 'user.email', 't@example.test');
  await writeFile(join(root, '.gitignore'), '.io/\n'); await git('add', '.gitignore'); await git('commit', '-qm', 'base');
  const directory = join(root, 'docs/specs', planSetId);
  await mkdir(directory, { recursive: true });
  const request = 'refund an order 기능 만들어';
  const head = '# 분석\n\n요청 원문: "refund an order 기능 만들어"\n\n### 요청 기능\n\n| 요청 기능 | 요청 문구 | 제안자 | 결정 | 출처 | 내용 |\n|---|---|---|---|---|---|\n| refund an order | "refund an order" | REQUESTER | 확정 | 요청 | 환불 |\n\n'
    + '| ID | 구분 | 역할 | 실행 | 선택 근거 | 승인 |\n|---|---|---|---|---|---|\n| REQUESTER | 요청자 | 요청자 | 관점 | "refund an order" | - |\n';
  const rows = (names, approval) => names.map((id) => `| ${id} | stakeholder | role ${id} | 실행 | "refund" | ${approval} |`).join('\n');
  const evaluate = (envelope, extra = {}) => evaluateStakeholderAnalysisGate({ root, envelope, input: { skill: 'discover', scope: request, session_directory: session, context: { plan_set_id: planSetId, stage_id: 'discover', ...extra } } });
  const write = (text) => writeFile(join(directory, 'stakeholder-analysis.md'), text);
  const answer = async (execution, titles) => {
    const at = join(session, 'runtime/executions', execution);
    await mkdir(at, { recursive: true });
    const questions = titles.map((title, i) => ({ question_id: `${execution}:${i + 1}`, title }));
    await writeFile(join(at, 'result.json'), JSON.stringify({ questions }));
    await writeFile(join(at, 'decision-answers.json'), JSON.stringify(questions.map((q) => ({ question_id: q.question_id, answer: '승인' }))));
  };

  // 1. propose
  await write(head + rows(['PROP-01', 'PROP-02'], '대기'));
  const proposed = await evaluate({ status: 'action_required', result: { questions: [{ title: 'PROP-01 참여자' }, { title: 'PROP-02 참여자' }] } });
  assert.deepEqual(proposed.errors, []);
  assert.equal(await evaluateRequirementsDocumentGate({ root, input: { skill: 'discover', context: { plan_set_id: planSetId } }, envelope: { status: 'action_required' } }), null);
  assert.ok(!(await evaluate({ status: 'completed' })).ok);

  // 2. publish, answer, save cards
  await answer('e1', ['PROP-01', 'PROP-02']);
  const saved = await saveApprovedCards(root, ['PROP-01', 'PROP-02'].map((key) => ({ key, card: { ...card(key), role: `role ${key}` } })), { 'PROP-01': { action: 'approve' }, 'PROP-02': { action: 'approve' } }, { record: join(session, 'runtime/stakeholders', planSetId, 'cards.json') });
  const voters = saved.saved.map((entry) => entry.id);
  const resume = { previous_result_ref: 'runtime/executions/e1/result.json' };
  const bare = head + rows(voters, 'e1:1');
  await write(bare);
  const missing = (await evaluate({ status: 'completed' }, resume)).errors.map((e) => e.code);
  assert.ok(missing.includes('OPEN_FACTS_MISSING') && missing.includes('DISCUSSION_MISSING'), `no legacy exemption: ${missing}`);

  // 3. discussion, questions
  const book = { participants: voters.map((id) => ({ persona_id: id, card: card(id) })), issues: [issue('ISS-01')], replies: [] };
  for (const id of voters) reply(book, id, 2, { 'ISS-01': yes() });
  await mkdir(join(session, 'runtime/stakeholders', planSetId), { recursive: true });
  await writeFile(join(session, 'runtime/stakeholders', planSetId, 'discussion.json'), JSON.stringify(book));
  const open = '\n\n### 미확정 사실\n\n| ID | 구분 | 사실 | 바뀌는 동작 | 처리 | 근거 |\n|---|---|---|---|---|---|\n| OPEN-01 | 이용 조건 | 로그인 | 접근 | 확정 | 요청 원문 "refund an order" |\n\n';
  await write(bare + open + renderTables(book));
  const asked = await evaluate({ status: 'action_required', result: { questions: [{ title: 'ISS-01 묶음 승인' }] } }, resume);
  assert.deepEqual(asked.errors, []);

  // 4. completed
  await answer('e2', ['ISS-01 묶음 승인']);
  book.issues[0] = { ...book.issues[0], decision: 'O1 채택', decision_source: 'e1:1' };
  await write(bare + open + renderTables(book));
  assert.ok((await evaluate({ status: 'completed' }, resume)).errors.some((e) => e.code === 'ISSUE_UNDECIDED'), 'a source that did not ask the issue is refused');
  book.issues[0].decision_source = 'e2:1';
  await write(bare + open + renderTables(book));
  assert.deepEqual((await evaluate({ status: 'completed' }, resume)).errors, []);

  const status = async () => (await git('status', '--porcelain', '--untracked-files=all')).stdout;
  assert.match(await status(), new RegExp(`docs/domain/stakeholders/${voters[0]}\\.md`));
  const rawPath = join(session, 'raw.json');
  await writeFile(rawPath, JSON.stringify({ status: 'completed', code: 'OK' }));
  await commitWorkflowDocuments({ root, rawPath, input: { skill: 'discover', session_directory: session, context: { plan_set_id: planSetId } } });
  assert.equal(await status(), '');

  // The user's later edit of a committed card stays theirs.
  const edited = join(root, 'docs/domain/stakeholders', `${voters[0]}.md`);
  await writeFile(edited, `${await readFile(edited, 'utf8')}\nuser note\n`);
  await commitWorkflowDocuments({ root, rawPath, input: { skill: 'discover', session_directory: session, context: { plan_set_id: planSetId } } });
  assert.match(await status(), new RegExp(`M docs/domain/stakeholders/${voters[0]}\\.md`));
});

test('an analysis published in the earlier format stays valid when its stage resumes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'discussion-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'docs/specs/20260101-old');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'stakeholder-analysis.md'), '# 분석\n\n| ID | 구분 | 역할 | 실행 | 선택 근거 |\n|---|---|---|---|---|\n| REQUESTER | 요청자 | 요청자 | 요청 원문 | 기능 |\n| SH-01 | stakeholder | 운영자 | 실행 | "refund" |\n| SH-02 | stakeholder | 고객 | 실행 | "refund" |\n');
  const codes = async (context) => (await evaluateStakeholderAnalysisGate({ root, envelope: { status: 'completed' }, input: { skill: 'discover', scope: 'refund an order 기능 만들어', context: { plan_set_id: '20260101-old', ...context } } })).errors.map((e) => e.code);
  assert.ok((await codes({})).includes('DISCUSSION_MISSING'), 'a new analysis needs the discussion');
  const resumed = await codes({ previous_result_ref: 'runtime/executions/e1/result.json' });
  assert.deepEqual(resumed.filter((code) => /DISCUSSION|PARTICIPANT|ROUND3|QUESTION/.test(code)), []);
});

test('native finish path: propose, answer, save cards through the CLI, discuss, ask, answer and complete', async (t) => {
  const request = 'refund an order 기능 만들어';
  const flow = await consumerWorkflow(t, request);
  const { workspace, specPath, planSetId } = flow;
  const analysisPath = specPath('stakeholder-analysis.md');
  const ask = (id, title, options) => withDecisionContext({ question_id: id, title, recommended_option_id: options[0][0], rationale: '근거', decision_kind: null,
    options: options.map(([optionId, label]) => ({ id: optionId, label, consequence: label, evidence: [], scope_effect: 'within' })) });
  const head = '# 분석\n\n요청 원문: "refund an order 기능 만들어"\n\n### 요청 기능\n\n| 요청 기능 | 요청 문구 | 제안자 | 결정 | 출처 | 내용 |\n|---|---|---|---|---|---|\n| refund an order | "refund an order" | REQUESTER | 확정 | 요청 | 환불 |\n\n'
    + '| ID | 구분 | 역할 | 실행 | 선택 근거 | 승인 |\n|---|---|---|---|---|---|\n| REQUESTER | 요청자 | 요청자 | 관점 | "refund an order" | - |\n';
  const rows = (entries) => entries.map(([id, approval]) => `| ${id} | stakeholder | role ${id} | 실행 | "refund" | ${approval} |`).join('\n');

  // 1. propose
  const first = await flow.beginStage('discover');
  await flow.submitStage(first, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '참여자 승인', files: { [analysisPath]: head + rows([['PROP-01', '대기'], ['PROP-02', '대기']]) },
    questions: ['PROP-01', 'PROP-02'].map((id) => ask(id, `${id} 참여자를 승인할까요?`, [['approve', '승인'], ['remove', '제외']])) });
  const proposed = flow.finishStage(first);
  assert.equal(proposed.status, 0, proposed.stderr || proposed.stdout);
  assert.equal(JSON.parse(proposed.stdout).status, 'action_required', proposed.stdout.slice(0, 2000));
  const asked = JSON.parse(proposed.stdout).result;

  // 2. answer, then the next execution saves the approved cards
  const second = await flow.beginStage('discover', { extraArgs: ['--answer', JSON.stringify(asked.questions.map((q) => ({ question_id: q.question_id, answer: '승인' })))] });
  // The session directory as discussion.md tells a stage worker to find it.
  const session = (await run(process.execPath, [join(workspace, '.harness/scripts/harness-session-output.mjs'), '--root', workspace], { cwd: workspace })).stdout.trim();
  const ledgerPath = join(session, 'runtime/stakeholders', planSetId, 'discussion.json');
  await mkdir(join(session, 'runtime/stakeholders', planSetId), { recursive: true });
  const proposalsPath = join(session, 'runtime/stakeholders', planSetId, 'proposals.json');
  await writeFile(proposalsPath, JSON.stringify({ proposals: ['PROP-01', 'PROP-02'].map((key) => ({ key, card: { ...card(key), role: `role ${key}` } })), decisions: { 'PROP-01': { action: 'approve' }, 'PROP-02': { action: 'approve' } } }));
  const { stdout } = await run(process.execPath, [join(workspace, '.harness/scripts/harness-stakeholder-discussion.mjs'), 'participants', '--ledger', ledgerPath, '--input', proposalsPath, '--root', workspace], { cwd: workspace });
  const voters = JSON.parse(stdout).saved.map((entry) => entry.id);

  // 3. discussion and its question
  const book = { participants: voters.map((id) => ({ persona_id: id, card: card(id) })), issues: [issue('ISS-01')], replies: [] };
  for (const id of voters) reply(book, id, 2, { 'ISS-01': yes() });
  await writeFile(ledgerPath, JSON.stringify(book));
  const open = '\n\n### 미확정 사실\n\n| ID | 구분 | 사실 | 바뀌는 동작 | 처리 | 근거 |\n|---|---|---|---|---|---|\n| OPEN-01 | 이용 조건 | 로그인 | 접근 | 확정 | 요청 원문 "refund an order" |\n\n- 추천 조합 시나리오: 함께 적용해도 모순 없다.\n';
  const analysis = head + rows(voters.map((id, i) => [id, asked.questions[i].question_id])) + open + renderTables(book);
  await flow.submitStage(second, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '합의 승인', files: { [analysisPath]: analysis },
    questions: [ask('ISS-bundle', '전원 합의 ISS-01 을 승인할까요?', [['approve', '전부 승인'], ['each', '항목별로 다시 묻기']])] });
  const questioned = flow.finishStage(second);
  assert.equal(questioned.status, 0, questioned.stderr || questioned.stdout);
  assert.equal(JSON.parse(questioned.stdout).status, 'action_required', questioned.stdout.slice(0, 2000));
  const agreement = JSON.parse(questioned.stdout).result;

  // 4. answer and complete
  const questionId = agreement.questions[0].question_id;
  const third = await flow.beginStage('discover', { extraArgs: ['--answer', JSON.stringify([{ question_id: questionId, answer: '전부 승인' }])] });
  Object.assign(book.issues[0], { decision: 'O1', decision_source: questionId });
  const decided = head + rows(voters.map((id, i) => [id, asked.questions[i].question_id])) + open + renderTables(book);
  await flow.submitStage(third, { files: { [analysisPath]: decided }, artifacts: [{ path: analysisPath, kind: 'stakeholder_analysis' }] });
  const completed = flow.finishStage(third);
  assert.equal(completed.status, 0, completed.stderr || completed.stdout);
  assert.equal(JSON.parse(completed.stdout).status, 'completed', completed.stdout.slice(0, 2000));
  for (const id of voters) assert.match(flow.treeGit('log', '--name-only', '--format=%s'), new RegExp(`docs/domain/stakeholders/${id}\\.md`));
  assert.doesNotMatch(flow.treeGit('status', '--short'), /docs\/domain\/stakeholders/);
});
