import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { carriedRefs, dropSettledAnswers, settleUserSources } from '../.harness/src/workflow/stage-answers.mjs';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { answersFingerprint, changedLines, evaluateRequirementsDocumentGate, recordApprovedRequirementsDefaults, requirementsChanges, requirementsDefaults } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { compactFinished } from '../.harness/src/workflow/stage-cli.mjs';
import { keepRewrite } from '../.harness/src/workflow/requirements-rewrite.mjs';
import { doc, gapTable, inReaderLayout, reviewed } from './support/decision-fixtures.mjs';
import { writeContextMap } from './support/context-map.mjs';

const PLAN = 'community', DOC = `docs/specs/${PLAN}/requirements.md`, REVIEW = `docs/specs/${PLAN}/requirements-review.md`;
const ASKED = 'requirements-run-002-xgr';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'stage-answers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, value) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value)); };
  const read = (path) => readFile(join(root, path), 'utf8');
  const exists = (path) => access(join(root, path)).then(() => true, () => false);
  const input = (id, context = {}) => write(`.io/${PLAN}/requirements/${id}/input.json`, { schema_version: 1, execution_id: id, skill: 'requirements', context: { stage_id: 'requirements', plan_set_id: PLAN, ...context } });
  const execution = (id, name, value) => write(`.io/runtime/executions/${id}/${name}`, value);
  return { root, write, read, exists, input, execution };
}

test('a new attempt takes over the documents of a completed one, and nothing the user said to it', () => {
  const refs = ['markdown', 'previous_execution_input', 'previous_execution_result', 'answered_question_result', 'dependency_gap_result', 'upstream_user_revision'].map((kind) => ({ base: 'session', path: kind, kind }));
  assert.deepEqual(carriedRefs(refs, { completed: true }).map(({ kind }) => kind), ['markdown']);
  assert.deepEqual(carriedRefs(refs, { completed: false }).map(({ kind }) => kind), ['markdown', 'previous_execution_input', 'previous_execution_result', 'answered_question_result', 'dependency_gap_result']);
});

test('a completed run removes its answers and requests, and leaves those of a run that is still open or another ticket', async (t) => {
  const { root, input, execution, exists, read } = await setup(t);
  const request = { feedback: '근거를 고쳐', inbound: '근거를 고쳐' };
  for (const [id, context] of [['old', { user_revision: true }], ['asked', { user_revision: true }], ['other', { plan_id: 'b' }], ['last', {}]]) {
    await input(id, context);
    for (const name of ['answers.json', 'decision-answers.json', 'pending-answers.json', 'deferred-answers.json']) await execution(id, name, []);
  }
  await execution('asked', 'feedback.json', { ...request, gate_rejections: [{ execution_id: 'asked' }] });
  await execution('last', 'feedback.json', { feedback: 'Upstream changed' });
  const attempts = [{ execution_id: 'old', status: 'completed', code: 'OK' }, { execution_id: 'asked', status: 'waiting', code: 'USER_DECISION_REQUIRED' }, { execution_id: 'other', status: 'waiting', code: 'USER_DECISION_REQUIRED' }];
  const drop = (status, code) => dropSettledAnswers({ root, stageId: 'requirements', executionId: 'last', state: { stages: { requirements: { execution_id: 'last', status, code, attempts } } } });
  assert.deepEqual(await drop('waiting', 'USER_DECISION_REQUIRED'), [], 'an open run still needs them');
  const removed = await drop('completed', 'OK');
  assert.equal(removed.length, 9);
  for (const id of ['asked', 'last']) assert.equal(await exists(`.io/runtime/executions/${id}/answers.json`), false, id);
  for (const id of ['old', 'other']) assert.equal(await exists(`.io/runtime/executions/${id}/answers.json`), true, `${id} is another run`);
  assert.deepEqual(JSON.parse(await read('.io/runtime/executions/asked/feedback.json')), { gate_rejections: [{ execution_id: 'asked' }] }, 'the refusals stay for the efficiency report');
  assert.equal(await exists('.io/runtime/executions/last/feedback.json'), true, 'a note of Harness is no word of the user');
});

test('a finished document says that the user decided, not where the removed answer was', () => {
  const uuid = 'requirements-fix-5ec92535-bae8-4976-8b8f-e63b6a9a53f5:2';
  const text = ['| BIZ-01 | 실패 | 자료 | 확정 | EX-03 (answers.json ' + uuid + ') |', '## 7. 출처 기록', '', '| ID | 출처 | 참조 |', '|---|---|---|',
    `| INV-01 | 사용자 답변 ${ASKED}:1 | 같은 말을 옮긴 문장 |`, '| INV-02 | 사용자 수정 지시 | 근거를 고쳐 |', '| INV-03 | 요청 해석(에이전트 제안) | 문장을 고름 |', `| INV-04 | CAND-02 채택, OPEN-01, answers.json ${uuid} | - |`,
    '## 항목별 출처', `- BIZ-02 :: INV-01 :: - :: — 출처: answers.json ${uuid}, answers.json ${uuid}`].join('\n');
  const settled = settleUserSources(text);
  assert.equal(settled, ['| BIZ-01 | 실패 | 자료 | 확정 | EX-03 (사용자 결정) |', '## 7. 출처 기록', '', '| ID | 출처 | 참조 |', '|---|---|---|',
    '| INV-01 | 사용자 결정 | - |', '| INV-02 | 사용자 결정 | - |', '| INV-03 | 요청 해석(에이전트 제안) | 문장을 고름 |', '| INV-04 | 사용자 결정 | CAND-02, OPEN-01 |',
    '## 항목별 출처', '- BIZ-02 :: INV-01 :: - :: — 출처: 사용자 결정'].join('\n'));
  assert.equal(settleUserSources(settled), settled);
  const table = '## 7. 출처 기록\n\n| ID | 출처 | 참조 |\n|---|---|---|';
  assert.equal(settleUserSources(`${table}\n| INV-01 | 사용자 결정 | ISS-01 |\n| INV-02 | 사용자 결정 | - |\n\n| INV-01 | 사용자 답변 | tactical-design-run-001-abc:1 |\n| EX-01 | 사용자 결정 | - |\n\n## 항목별 출처`),
    `${table}\n| INV-01 | 사용자 결정 | ISS-01 |\n| INV-02 | 사용자 결정 | - |\n| EX-01 | 사용자 결정 | - |\n\n## 항목별 출처`, 'a row appended after a blank line joins the one that stood there');
  assert.equal(settleUserSources('## 7. 출처 기록\n| INV-103 | 사용자 결정 | ISS-03, ISS-10 |').split('\n')[1], '| INV-103 | 사용자 결정 | ISS-03, ISS-10 |', 'the discussion decision a rule follows stays named');
  const mixed = (source, note) => settleUserSources(`## 7. 출처 기록\n| INV-05 | ${source} | ${note} |`).split('\n')[1];
  assert.equal(mixed('요청 해석(에이전트 제안)', '문장을 고름; 사용자 수정 지시 “재준비 미뤄”'), '| INV-05 | 요청 해석(에이전트 제안) | 문장을 고름; 사용자 결정 |');
  assert.equal(mixed('사용자 수정 지시; 요청 해석(에이전트 제안)', '사용자 수정 지시: 계약 쪽이 맞는데. 나머지는 에이전트 제안이다'), '| INV-05 | 사용자 결정; 요청 해석(에이전트 제안) | 사용자 결정. 나머지는 에이전트 제안이다 |');
});

// The accident this guards against: a rerun with no change asked, a worker that came across an instruction of weeks ago, and a rule the user
// had since decided otherwise.
async function committed(t, shape = (value) => value, files = {}) {
  const context = await setup(t), { root, write } = context;
  writeContextMap(root, PLAN);
  const git = (...args) => { const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(run.status, 0, run.stderr); };
  const text = shape(settleUserSources(doc('settlement')));
  await write(DOC, text);
  await write('.gitignore', '.io\n');
  for (const [path, value] of Object.entries(files)) await write(path, value);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'approved');
  await write('.io/runtime/orchestrator/state.json', { stages: { requirements: { execution_id: 'rf-1', status: 'running', attempts: [{ execution_id: ASKED, status: 'waiting', code: 'USER_DECISION_REQUIRED' }] } } });
  await context.input(ASKED, { user_revision: true });
  await context.input('rf-1', {});
  await context.execution(ASKED, 'feedback.json', { feedback: RERUN_FEEDBACK, inbound: RERUN_FEEDBACK });
  await context.execution('rf-1', 'subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(reviewed('settlement')) })}\n`);
  const gate = async (next) => {
    await write(DOC, next);
    return evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: PLAN } }, envelope: { status: 'completed', code: 'OK' } });
  };
  const overturned = (verdict) => verdict.errors.filter(({ code }) => code === 'USER_DECISION_CHANGED').map(({ message }) => message);
  return { ...context, git, text, gate, overturned };
}
const PERMISSION = '정산서는 재무 담당자에게만 보인다', OTHER = '정산서는 모든 직원에게 보인다';

test('a rule the user decided is not changed or removed without a new word of the user', async (t) => {
  const { text, gate, overturned, execution } = await committed(t);
  const [message, ...more] = overturned(await gate(text.replace(PERMISSION, OTHER)));
  assert.equal(more.length, 0);
  assert.ok(message.includes('INV-02') && message.includes(PERMISSION), message);
  assert.equal(overturned(await gate(text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 수정 지시`))).length, 1, 'a rerun is no request to change it');
  assert.match(overturned(await gate(text.split('\n').filter((line) => !line.includes(PERMISSION)).join('\n')))[0], /INV-02[\s\S]*was removed/);
  assert.deepEqual(overturned(await gate(text.replace(PERMISSION, `[SC-01]  ${PERMISSION}.`))), [], 'ids, spacing and punctuation are no change');
  assert.deepEqual(overturned(await gate(text.replace('환불된 거래는 합계에서 뺀다', '환불된 거래도 합계에 넣는다'))), [], 'a default of the agent may change');
  // A real answer about this rule, and only this rule, allows it.
  await execution(ASKED, 'decision-answers.json', [{ question_id: `${ASKED}:1`, answer: '모든 직원' }]);
  assert.equal(overturned(await gate(text.replace(PERMISSION, OTHER))).length, 1, 'an answer to another question does not');
  assert.deepEqual(overturned(await gate(text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 답변 ${ASKED}:1`))), []);
});

test('a decision of a discussion held after the document was written settles the rules that cite it', async (t) => {
  const ANALYSIS = DOC.replace('requirements.md', 'stakeholder-analysis.md'), issue = (id, text) => `### ${id} 이름\n\n**결정**: ${text}\n\n- 관련 의도: INT-01\n\n`;
  const before = `# 분석\n\n## 사용자 결정\n\n${issue('ISS-01', '재무만 본다')}${issue('ISS-02', '그대로')}## 끝\n`;
  const { git, write, text, gate, overturned } = await committed(t, undefined, { [ANALYSIS]: before });
  const cites = (id) => text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 결정 ${id}`);
  assert.equal(overturned(await gate(cites('ISS-01'))).length, 1, 'a decision the document was written with is no newer word');
  await write(ANALYSIS, before.replace('재무만 본다', '모두 본다').replace('## 끝', `${issue('ISS-03', '모두 본다')}## 끝`));
  git('commit', '-qm', 'discussion', '--', ANALYSIS);
  assert.deepEqual([overturned(await gate(cites('ISS-01'))), overturned(await gate(cites('ISS-03')))], [[], []]);
  assert.match(overturned(await gate(cites('ISS-02')))[0], /cite that ISS id/, 'an unchanged decision does not');
});

test('an answer the user gave the stage that handed the point back settles the rule it is about', async (t) => {
  const { text, gate, overturned, execution, input } = await committed(t);
  const asker = 'tactical-design-run-001-abc', back = 'tactical-design-run-002-abc', changed = text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 답변 ${asker}:1`);
  await input('rf-1', { reopen: { blocked_execution_id: back } });
  await execution(back, 'answers.json', [{ question_id: `${asker}:1`, answer: '모든 직원' }]);
  await execution(back, 'result.json', { dependency_gap: '- BIZ-01 (INV-02): 누가 보나요? → 모든 직원' });
  assert.equal(overturned(await gate(changed)).length, 1, 'an answer the gap does not name is no reason');
  await execution(back, 'result.json', { dependency_gap: `- BIZ-01 (INV-02): 누가 보나요? → 모든 직원 [사용자 답변 ${asker}:1]` });
  assert.deepEqual(overturned(await gate(changed)), []);
});

test('the settled document still names the moment of use it follows, which has no id', () => {
  const row = (source) => `## 7. 출처 기록\n\n| ID | 출처 | 참조 |\n|---|---|---|\n| INV-01 | ${source} |`;
  assert.equal(settleUserSources(row('사용자 결정 | 글을 쓴다, INT-02'), ['글을 쓴다', '글을 읽는다']), row('사용자 결정 | INT-02, 글을 쓴다'));
  assert.equal(settleUserSources(row('사용자 결정 | INT-02, 글을 쓴다'), ['글을 쓴다']), row('사용자 결정 | INT-02, 글을 쓴다'), 'settled twice stays the same');
});

test('a request of the user to change it allows it, and the finished document keeps no trace of the request', async (t) => {
  const { text, gate, overturned, execution, read } = await committed(t, inReaderLayout);
  await execution(ASKED, 'feedback.json', { feedback: '모든 직원에게 보여 줘', inbound: '모든 직원에게 보여 줘' });
  const next = text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 수정 지시 "모든 직원에게 보여 줘"`);
  const verdict = await gate(next);
  assert.deepEqual(overturned(verdict), []);
  assert.equal(verdict.ok, true, JSON.stringify(verdict.errors));
  const documents = `${await read(DOC)}${await read(REVIEW)}`;
  assert.ok(documents.includes(OTHER));
  assert.doesNotMatch(documents, /사용자 수정 지시|보여 줘/);
});

test('the check after the commit accepts the document it settled, and judges it anew when a later review arrives', async (t) => {
  const { root, text, gate, execution, read } = await committed(t, inReaderLayout);
  await execution(ASKED, 'decision-answers.json', [{ question_id: `${ASKED}:1`, answer: '모든 직원' }]);
  const review = (extra) => ({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(extra) });
  const verified = { ...review({ unsupported: [], conflicts: [] }), answers_fingerprint: answersFingerprint(new Map([[`${ASKED}:1`, '모든 직원']])) };
  await execution('rf-1', 'subagents.jsonl', `${[review(reviewed('settlement')), verified].map((item) => JSON.stringify(item)).join('\n')}\n`);
  const verdict = await gate(text.replace(`${PERMISSION} — 출처: 사용자 결정`, `${OTHER} — 출처: 사용자 답변 ${ASKED}:1`));
  assert.equal(verdict.ok, true, JSON.stringify(verdict.errors));
  assert.doesNotMatch(`${await read(DOC)}${await read(REVIEW)}`, new RegExp(ASKED));
  const again = () => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: PLAN } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal((await again()).ok, true);
  await execution('rf-1', 'subagents.jsonl', `${JSON.stringify(review(reviewed('settlement', { gaps: [{ biz: 'BIZ-01', impact: 'high', kind: 'scoring', gap: 'x', why_it_changes_the_result: 'y', quote: 'z' }] })))}\n`);
  assert.equal((await again()).ok, false);
});

test('the approval request shows what changed since the last approval beside its old text', async (t) => {
  const { root, write, text } = await committed(t);
  assert.deepEqual(requirementsChanges({ root, planSetId: PLAN }), [], 'nothing was approved yet');
  recordApprovedRequirementsDefaults({ root, planSetId: PLAN });
  assert.deepEqual(requirementsChanges({ root, planSetId: PLAN }), []);
  await write(DOC, text.replace(PERMISSION, OTHER).split('\n').filter((line) => !line.includes('INV-04 ')).join('\n'));
  const changes = requirementsChanges({ root, planSetId: PLAN });
  assert.equal(changes.length, 2);
  assert.ok(changes[0].startsWith('INV-02 변경') && changes[0].includes(PERMISSION) && changes[0].includes(OTHER), changes[0]);
  assert.ok(changes[1].startsWith('INV-04 삭제'), changes[1]);
  assert.equal(changedLines('EX-01', 'EX-01 실패: 상황: 중단; 처리: 표시', 'EX-01 실패: 상황: 중단; 처리: 숨김'), 'EX-01 실패 변경 · 뺀 줄: 처리: 표시 · 넣은 줄: 처리: 숨김', 'an unchanged line is not repeated');
  // The finish result carries the same list, so the orchestrator neither diffs nor reads the document.
  const defaults = requirementsDefaults({ root, planSetId: PLAN });
  assert.deepEqual(defaults.changes, changes);
  const out = compactFinished({ envelope: { status: 'completed', code: 'OK', result: {} }, stageId: 'requirements', executionId: 'rf-1', requirementsDefaults: defaults, priorApprovalAt: '2026-12-02T08:00:00.000Z' });
  assert.deepEqual(out.changes_ko, changes);
  assert.match(out.next, /Show every changes_ko line verbatim/);
  assert.doesNotMatch(out.next, /Run `git diff/);
  await write(DOC, `${text.replace('INV-04 ', 'INV-05 새 규칙이다 — 출처: 사용자 결정\n  - INV-04 ')}`);
  assert.deepEqual(requirementsChanges({ root, planSetId: PLAN }).map((line) => line.slice(0, 9)), ['INV-05 추가']);
});

test('a document of the former layout is rewritten whole, and the approval then lists only what was already open', async (t) => {
  const { root, text, gate, execution, read } = await committed(t);
  recordApprovedRequirementsDefaults({ root, planSetId: PLAN });
  const unconverted = await gate(text.replace('환불된 거래는 합계에서 뺀다', '환불된 거래도 합계에 넣는다'));
  assert.deepEqual(unconverted.errors.filter(({ code }) => code === 'REQUIREMENTS_LAYOUT').length, 1, 'one error for the document, not one per rule');
  const rewritten = inReaderLayout(text).replace(PERMISSION, '정산서 열람: 재무 담당자만');
  const without = rewritten.replace(/##### INV-04 [\s\S]*?(?=\n#)/, '');
  assert.notEqual(without, rewritten);
  assert.deepEqual((await gate(without)).errors.filter(({ code }) => code === 'REWRITE_RULE_LOST').map(({ id }) => id), ['INV-04']);
  await execution('rf-1', 'rewrite-map.json', { 'INV-04': ['INV-02'] });
  assert.deepEqual((await gate(without)).errors.filter(({ code }) => code === 'REWRITE_RULE_LOST'), []);
  const pending = await read(`.io/runtime/executions/rf-1/rewrite-approved.json`).catch(() => null);
  assert.equal(pending, null, 'only a checked draft is kept');
  // The runner checks the draft first, commits, and then checks the committed document.
  const approved = JSON.parse(await read(`.io/runtime/orchestrator/requirements-approved-rules-${PLAN}.json`));
  keepRewrite(root, 'rf-1', { before: new Map(Object.entries(approved)), map: {} });
  const added = rewritten.replace('##### INV-04 ', '##### INV-05 새 규칙\n정산서는 3년 보관\n\n##### INV-04 ');
  const done = await gate(added);
  assert.equal(done.ok, true, JSON.stringify(done.errors));
  assert.deepEqual(requirementsChanges({ root, planSetId: PLAN }).map((line) => line.slice(0, 9)), ['INV-05 추가'], 'rewording is no change of the rules');
});
