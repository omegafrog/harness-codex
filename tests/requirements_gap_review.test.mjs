import { applyEdits, lineText, recordUserEdits } from '../.harness/src/workflow/requirements-edits.mjs';
import './support/trusted-codex-home.mjs';
import { settleUserSources } from '../.harness/src/workflow/stage-answers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { uncheckedAnswers, answersFingerprint, carriedGapReview, checkRequirementsDocument, evaluateRequirementsDocumentGate, gapReviewEvidenceErrors, gapReviewScope } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { findExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { resolveSkillSession } from '../.harness/src/workflow/stage-runtime.mjs';
import { finishNext } from '../.harness/src/workflow/stage-cli.mjs';
import { STAGE_REFERENCES, MAX_INLINED_REFERENCE_BYTES, referenceBlocks } from '../.harness/src/workflow/stage-references.mjs';
import { SOLO_STAGE_SKILLS } from '../.harness/src/workflow/stage-runtime.mjs';
import { transformSourceContent } from '../.harness/src/installer/transforms.mjs';
import { FRESH_AGENT_TYPES, freshAgentDecision } from '../.harness/scripts/harness-fresh-agent.mjs';
import { consumerWorkflow, sourceRoot } from './support/consumer-workflow.mjs';

const read = (path) => readFile(join(sourceRoot, path), 'utf8');
import { biz, doc as kindDoc, gapTable, inReaderLayout, reviewed, rows, table65, NONE_66 as NONE } from './support/decision-fixtures.mjs';
import { writeContextMap } from './support/context-map.mjs';

const doc = (gaps, display) => kindDoc('lookup', { gaps, ...(display ? { display } : {}) });
const check = (text, stage = 'requirements-fix', analysis = null) => checkRequirementsDocument({ requirements: text, stage, complete: true, analysis });
const codes = (verdict) => verdict.errors.map(({ code }) => code);
const output = (extra = {}) => ({ ...reviewed('lookup'), ...extra });


test('6.6 is required at requirements-fix completion: a table of judged rows or the one `없음 — reason` line', () => {
  assert.deepEqual(codes(check(doc(NONE))), []);
  assert.deepEqual(codes(check(doc(gapTable(['GAP-01', 'BIZ-01', 'high', '회원이 아닌 사람의 조회가 보이는지', '확정', 'INV-01'])))), []);
  assert.deepEqual(codes(check(doc(gapTable(['GAP-01', 'BIZ-01', 'low', '목록 정렬이 어떤지', '기본값', 'INV-03'])))), []);
  assert.deepEqual(codes(check(doc(gapTable(['GAP-01', 'BIZ-01', 'high', '주문을 누르면 무엇이 보이는지', '해당 없음', '이 업무는 목록만 보이고 주문을 누르는 동작을 다루지 않는다'])))), []);
  assert.deepEqual(codes(check(doc(''))), ['GAP_REVIEW_INCOMPLETE'], 'the section is required');
  assert.equal(check(doc('')).errors[0].owner_stage, 'requirements', 'gate findings name the merged stage');
  const bad = (...row) => check(doc(gapTable(row)));
  assert.deepEqual(codes(bad('GAP-01', 'BIZ-01', 'low', '추측', '확정', '요청 원문')), ['GAP_REVIEW_INCOMPLETE'], 'no id cited');
  assert.deepEqual(codes(bad('GAP-01', 'BIZ-01', 'low', '추측', '확정', 'INV-09')), ['GAP_REVIEW_INCOMPLETE'], 'an id of nowhere');
  assert.deepEqual(codes(bad('GAP-01', 'BIZ-09', 'low', '추측', '확정', 'INV-01')), ['GAP_REVIEW_INCOMPLETE'], 'not a BIZ of the document');
  const noted = (verdict, code, why) => { assert.deepEqual(verdict.errors, []); assert.ok(verdict.notes.some((note) => note.code === code && why.test(note.why)), `${code} ${why}`); };
  noted(bad('GAP-01', 'BIZ-01', 'low', '추측', '해당 없음', '요청에 없음'), 'DECISION_COVERAGE_INCOMPLETE', /short or vague/); // the 6.5 reason wording is a note; an empty reason still blocks
  assert.deepEqual(codes(bad('GAP-01', 'BIZ-01', 'low', '추측', '미정', 'INV-01')), ['GAP_REVIEW_INCOMPLETE'], 'only 확정, 기본값 or 해당 없음');
  assert.deepEqual(codes(bad('GAP-01', 'BIZ-01', 'high', '추측', '기본값', 'INV-03')), ['GAP_REVIEW_INCOMPLETE'], '기본값 only for low');
  noted(bad('GAP-01', 'BIZ-01', 'medium', '추측', '확정', 'INV-01'), 'GAP_REVIEW_INCOMPLETE', /not high or low/);
  noted(bad('1', 'BIZ-01', 'low', '추측', '확정', 'INV-01'), 'GAP_REVIEW_INCOMPLETE', /not GAP-nn/);
  noted(check(doc(gapTable(['GAP-01', 'BIZ-01', 'low', '추측', '확정', 'INV-01'], ['GAP-01', 'BIZ-01', 'low', '또 추측', '확정', 'INV-01']))), 'GAP_REVIEW_INCOMPLETE', /used twice/);
  assert.equal(bad('GAP-01', 'BIZ-01', 'low', '', '확정', 'INV-01').errors.length, 1, 'a row that names no guess still blocks');
  assert.deepEqual(codes(check(doc('\n### 6.6 빈틈 검토\n\n없음\n'))), ['GAP_REVIEW_INCOMPLETE'], 'a bare 없음 has no reason');
  assert.match(bad('GAP-01', 'BIZ-01', 'low', '추측', '확정', 'INV-09').errors[0].message, /6\.6 GAP-01 \(BIZ-01\)/);
});

test('6.6 has the exemptions of 6.5 and bounded-context checks it only when present', () => {
  assert.deepEqual(codes(check(doc(''), 'bounded-context')), [], 'absent at bounded-context');
  assert.deepEqual(codes(check(doc(gapTable(['GAP-01', 'BIZ-01', '추측', '확정', 'INV-09'])), 'bounded-context')), ['GAP_REVIEW_INCOMPLETE'], 'present and wrong at bounded-context');
  assert.deepEqual(codes(check(doc(NONE), 'bounded-context')), []);
  assert.deepEqual(codes(check(doc(''), 'requirements-fix', '# 분석\n\n- 판정: 생략\n')), [], 'a skipped analysis');
  assert.deepEqual(codes(check(doc('', '').replace('## 2. 업무', '## 2. 이벤트 흐름'))), [], 'an unnumbered document');
  assert.deepEqual(codes(checkRequirementsDocument({ requirements: doc(''), stage: 'requirements-fix', complete: false })), [], 'only completion checks');
});

test('runner evidence: the latest review by time wins even when an older execution is listed after the current one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-order-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = 'community';
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const stop = (result, recorded_at) => [{ event: 'SubagentStart', agent_id: 'r', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(result), recorded_at }];
  const log = (id, events) => write(`.io/runtime/executions/${id}/subagents.jsonl`, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  await write('.io/runtime/orchestrator/workflow.json', JSON.stringify({ stages: { 'requirements': { execution_id: 'rf-new', attempts: [{ execution_id: 'rf-old' }] } } }));
  await write(`docs/specs/${plan}/requirements.md`, doc(NONE));
  // rf-old (listed after the current execution) holds a stale failed review; rf-new holds the current good one.
  await log('rf-old', stop({ input_error: { mode: 'review', path: '/missing.md', reason: 'ENOENT' } }, '2001-01-01T00:00:00.000Z'));
  await log('rf-new', stop(output(), '2002-01-01T00:00:00.000Z'));
  const verdict = await evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-new', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal(verdict.ok, true, 'the newer review of the current execution is chosen, not the older failure');
  const typo = reviewed('lookup');
  await log('rf-new', stop({ ...typo, rows: typo.rows.map((row, index) => index ? row : { 'biz-06': row.biz, target: row.target, axis: row.axis, answered: true, impact: 'low', why: 'x' }) }, '2003-06-01T00:00:00.000Z'));
  const typoVerdict = await evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-new', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal(typoVerdict.ok, false);
  assert.equal(typoVerdict.errors.length, 1, 'one clear error, not a missing + extra pair');
  assert.match(typoVerdict.errors[0].message, /no "biz" field \(keys used: biz-06\//);
  // Duplicate and extra review rows change no verdict and no longer reject the document.
  const base = reviewed('lookup');
  await log('rf-new', stop({ ...base, rows: [...base.rows, base.rows[0], { biz: 'BIZ-09', axis: '실패', target: '없는 대상', answered: true, impact: 'low', why: 'x' }] }, '2003-01-01T00:00:00.000Z'));
  const loose = await evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-new', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal(loose.ok, true, 'a duplicate and an extra review row are tolerated');
});

test('runner evidence: the hook record shows the reviewer ran and every gap it returned has a row', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = 'community';
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const record = (...events) => write('.io/runtime/executions/rf-1/subagents.jsonl', `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  const reviewer = (result) => [{ event: 'SubagentStart', agent_id: 'r1', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'r1', agent_type: 'requirements_gap_reviewer', result: typeof result === 'string' ? result : JSON.stringify(result) }];
  const gap = (biz = 'BIZ-01') => ({ biz, impact: 'low', gap: '삭제 뒤 댓글', why_it_changes_the_result: '댓글이 남거나 사라진다', quote: '게시글 삭제' });
  const gate = async (requirements) => {
    await write(`docs/specs/${plan}/requirements.md`, requirements);
    return evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  };
  const withGap = doc(gapTable(['GAP-01', 'BIZ-01', 'low', '삭제 뒤 댓글이 보이는지', '확정', 'INV-01']));

  // No hook log at all (nothing recorded this execution, provider unknown): the document check alone applies.
  assert.equal((await gate(doc(NONE))).ok, true);
  await record({ event: 'SubagentStart', agent_id: 'w1', agent_type: 'workflow_stage' });
  const never = await gate(doc(NONE));
  assert.equal(never.ok, false);
  assert.match(never.errors[0].message, /recorded no finished requirements_gap_reviewer/);
  await record(...reviewer(output()));
  assert.equal((await gate(doc(NONE))).ok, true, 'it ran and found nothing');
  await record(...reviewer({ input_error: { mode: 'review', path: '/missing/current-requirements.md', reason: 'ENOENT' } }));
  assert.match((await gate(doc(NONE))).errors[0].message, /could not read its supplied input path \/missing\/current-requirements\.md/);
  await record(...reviewer(output()));
  assert.equal((await gate(doc(NONE))).ok, true, 'a later successful review replaces the failed input attempt');
  await record(...reviewer(output({ gaps: [gap()] })));
  const missing = await gate(doc(NONE));
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0].message, /returned 1 gap\(s\) for BIZ-01 but 6\.6 has 0 row/);
  assert.equal((await gate(withGap)).ok, true, 'every returned gap has a row');
  await record(...reviewer(output({ gaps: [gap(), gap()] })));
  assert.equal((await gate(withGap)).ok, false, 'two gaps, one row');
  await record(...reviewer('not json'));
  assert.match((await gate(withGap)).errors[0].message, /not the JSON object/);
  await record(...reviewer('```json\n' + JSON.stringify(output()) + '\n```'));
  assert.equal((await gate(doc(NONE))).ok, true, 'a fenced answer is read');
  await record(...reviewer({ gaps: [] }));
  assert.match((await gate(doc(NONE))).errors[0].message, /no "rows" and "missing_inputs"[\s\S]*Run the review again/, 'output of the older GUIDE is refused');
  await record(...reviewer({ input_error: { path: '/workspace/.io/current-draft/requirements.md', reason: 'ENOENT' } }));
  const missingInput = await gate(doc(NONE));
  assert.equal(missingInput.ok, false, 'an unreadable draft cannot look like a successful empty review');
  assert.match(missingInput.errors[0].message, /could not read its supplied input path \/workspace\/\.io\/current-draft\/requirements\.md/);

  // Live miss (a): an input row whose cited sentence does not itself answer the axis, judged high, must be settled by a real answer of this chain.
  const unanswered = output({ rows: reviewed('lookup', { over: { '입력·출처': { answered: false, impact: 'high' } } }).rows });
  await record(...reviewer(unanswered));
  const same = await gate(doc(NONE));
  assert.equal(same.ok, false);
  assert.match(same.errors[0].message, /"입력·출처".*does not itself answer the axis and the row is unchanged/);
  const settleWith = (cite) => kindDoc('lookup', { bizText: biz('lookup', 'BIZ-01', { extra: `\n  - INV-05 주문 내역은 주문 시스템이 정한 기록이다 — 출처: answers.json \`${cite}\`` }), list: rows('lookup', { over: { '입력·출처': [['BIZ-01', '입력·출처', '주문 기록', '확정', 'INV-05']] } }) });
  assert.equal((await gate(settleWith('이전-단계:1'))).ok, false, 'an earlier stage\'s answer does not settle it');
  assert.equal((await gate(settleWith('rf-1:4'))).ok, false, 'a made-up id of this chain has no recorded answer');
  assert.equal((await gate(settleWith('요청 해석(에이전트 제안)'))).ok, false, 'the author\'s own sentence does not settle it');
  await write('.io/runtime/executions/rf-1/decision-answers.json', JSON.stringify([{ question_id: 'rf-1:4', answer: '주문 시스템 기록 (A)' }]));
  // With answers in the chain the verify run is required too (recorded after the answer).
  const AFP1 = answersFingerprint(new Map([['rf-1:4', '주문 시스템 기록 (A)']]));
  const verifyRun = () => [{ event: 'SubagentStart', agent_id: 'v1', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'v1', agent_type: 'requirements_gap_reviewer', result: JSON.stringify({ unsupported: [], conflicts: [] }), answers_fingerprint: AFP1 }];
  assert.equal((await gate(settleWith('rf-1:4'))).ok, false, 'answers exist but no verify run is recorded');
  const verifyInputError = [{ event: 'SubagentStart', agent_id: 'v1', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'v1', agent_type: 'requirements_gap_reviewer', result: JSON.stringify({ input_error: { mode: 'verify', path: '/wrong/answers.json', reason: 'ENOENT' } }), answers_fingerprint: AFP1 }];
  await record(...reviewer(unanswered), ...verifyInputError);
  assert.match((await gate(settleWith('rf-1:4'))).errors[0].message, /verify run could not read its supplied input path \/wrong\/answers\.json/);
  await record(...reviewer(unanswered), ...verifyRun());
  assert.equal((await gate(settleWith('rf-1:4'))).ok, true, 'a recorded answer of this chain settles it');
  assert.equal((await gate(settleWith('rf-1:5'))).ok, false, 'only the recorded question id counts');
  await record(...reviewer(unanswered));
  await rm(join(root, '.io/runtime/executions/rf-1/decision-answers.json'));

  // Live miss (b): an input the document has no rows for; the reviewer names it.
  await record(...reviewer(output({ missing_inputs: [{ biz: 'BIZ-01', target: '회원 등급', why: '등급별로 다르게 보인다' }] })));
  const noInput = await gate(doc(NONE));
  assert.equal(noInput.ok, false);
  assert.match(noInput.errors.map((error) => error.message).join('\n'), /input "회원 등급" of BIZ-01 as missing, but 6\.5 has no "입력·출처" row/);
  const withInput = doc(NONE, table65(rows('lookup', { extra: [['BIZ-01', '입력·출처', '회원 등급', '확정', 'INV-01'], ['BIZ-01', '실패', '회원 등급', '확정', 'EX-01']] })));
  // The final 6.5 now has two more rows, so the review must be rerun against it (every final 6.5 row must be judged).
  await record(...reviewer(output({ rows: [...reviewed('lookup').rows, ...['입력·출처', '실패'].map((axis) => ({ biz: 'BIZ-01', target: '회원 등급', axis, answered: true, impact: 'low', why: '문장이 답한다' }))] })));
  assert.equal((await gate(withInput)).ok, true, 'the named input now has both rows');
  // Questions are returned before the review's rows exist: only completion needs the evidence.
  await write(`docs/specs/${plan}/requirements.md`, doc(''));
  await record({ event: 'SubagentStart', agent_id: 'w1', agent_type: 'workflow_stage' });
  const asking = await evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: plan } }, envelope: { status: 'action_required' } });
  assert.equal(asking.ok, true);
});

test('an unreadable reviewer input is not accepted as an empty review and a corrected run clears it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-input-error-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const gate = () => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-input', context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  await write('docs/specs/community/requirements.md', doc(NONE));
  const stop = (result) => write('.io/runtime/executions/rf-input/subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_id: 'reviewer', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(result) })}\n`);
  await stop({ input_error: { mode: 'review', path: '/missing/requirements.md', reason: 'ENOENT' } });
  const unreadable = await gate();
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.errors[0].message, /could not read its supplied input path \/missing\/requirements\.md/);
  await stop(output());
  assert.equal((await gate()).ok, true, 'the later successful review replaces the unreadable attempt');
});

test('an unreadable verify input remains a verify failure and a later corrected verify clears it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-verify-input-error-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const userText = kindDoc('lookup', {
    bizText: biz('lookup', 'BIZ-01', { extra: '\n  - INV-05 주문 내역은 주문 시스템이 정한 기록이다 — 출처: answers.json `rf-verify:1`' }),
    list: rows('lookup', { over: { '입력·출처': [['BIZ-01', '입력·출처', '주문 기록', '확정', 'INV-05']] } }),
  });
  await write('docs/specs/community/requirements.md', userText);
  await write('.io/runtime/executions/rf-verify/answers.json', JSON.stringify([{ question_id: 'rf-verify:1', answer: '주문 시스템 기록 (A)' }]));
  const AFPV = answersFingerprint(new Map([['rf-verify:1', '주문 시스템 기록 (A)']]));
  const stop = (result, verifies) => ({ event: 'SubagentStop', agent_id: 'reviewer', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(result), ...(verifies ? { answers_fingerprint: AFPV } : {}) });
  const record = async (...events) => write('.io/runtime/executions/rf-verify/subagents.jsonl', `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  const review = reviewed('lookup', { over: { '입력·출처': { answered: false, impact: 'high' } } });
  const gate = () => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-verify', context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  await record(stop(review), stop({ input_error: { mode: 'verify', path: '/missing/answers.json', reason: 'ENOENT' } }, true));
  const failed = await gate();
  assert.equal(failed.ok, false);
  assert.match(failed.errors[0].message, /verify run could not read its supplied input path \/missing\/answers\.json/);
  await record(stop(review), stop({ unsupported: [], conflicts: [] }, true));
  assert.equal((await gate()).ok, true, 'a later valid verify run supersedes the input error');
  const settled = reviewed('lookup');
  await record(stop({ ...settled, unsupported: [], conflicts: [] }, true));
  assert.equal((await gate()).ok, true, 'one run that reviews and checks the answers counts as both');
  assert.deepEqual(await uncheckedAnswers({ root, executionId: 'rf-verify' }), []);
  await record(stop({ ...settled, unsupported: [{ id: 'INV-05', quote: '주문 시스템이 정한 기록', why: 'x' }], conflicts: [] }, true));
  assert.match((await gate()).errors.map(({ message }) => message).join(), /the answer does not say/);
  await record(stop(settled, true));
  assert.equal((await gate()).ok, false, 'a review that did not check the answers leaves them open');
  assert.deepEqual(await uncheckedAnswers({ root, executionId: 'rf-verify' }), [{ question_id: 'rf-verify:1', answer: '주문 시스템 기록 (A)' }]);
});

test('a review older than the latest reopen of requirements-fix does not count', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-since-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = 'community';
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const input = (id, context) => ({ schema_version: 1, execution_id: id, skill: 'requirements', context: { stage_id: 'requirements', plan_set_id: plan, ...context } });
  await write(`.io/${plan}/requirements/rf-old/input.json`, JSON.stringify(input('rf-old', {})));
  await write(`.io/${plan}/requirements/rf-new/input.json`, JSON.stringify(input('rf-new', { reopen: { reason: 'dependency_gap' } })));
  await write('.io/runtime/orchestrator/state.json', JSON.stringify({ orchestrator_provider: 'codex', stages: { 'requirements': { execution_id: 'rf-new', started_at: '2026-02-01T00:00:00.000Z', attempts: [{ execution_id: 'rf-old', started_at: '2026-01-01T00:00:00.000Z' }] } } }));
  await write(`docs/specs/${plan}/requirements.md`, doc(NONE));
  const stop = (recorded_at) => `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(output()), recorded_at })}\n`;
  const gate = () => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-new', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  await write('.io/runtime/executions/rf-old/subagents.jsonl', stop('2026-01-15T00:00:00.000Z'));
  await write('.io/runtime/executions/rf-new/subagents.jsonl', '{"event":"SubagentStart","agent_id":"w","agent_type":"workflow_stage"}\n');
  const stale = await gate();
  assert.equal(stale.ok, false);
  assert.match(stale.errors[0].message, /older than the latest reopen/);
  await write('.io/runtime/executions/rf-new/subagents.jsonl', stop('2026-02-02T00:00:00.000Z'));
  assert.equal((await gate()).ok, true, 'a review after the reopen counts');
});

test('requirements-fix GUIDE: steps are numbered once and in order, cross references point at the right step, the reviewer is run once and merged into one batch', async () => {
  const guide = await read('.harness/internal-skills/requirements/GUIDE.md');
  const numbers = [...guide.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
  assert.deepEqual(numbers, numbers.map((_, index) => index + 1), 'no number is used twice');
  const step = (n) => guide.slice(guide.indexOf(`\n${n}. `) + 1).split(/\n(?=\d+\. |## )/)[0];
  assert.match(step(7), /requirements_gap_reviewer/);
  assert.match(step(7), /once per execution attempt chain/);
  assert.match(step(7), /exact current `input_path`/);
  assert.match(step(7), /current `requirements_draft_path`/);
  assert.match(step(7), /Never paste the document into the prompt/);
  assert.match(step(7), /targeted chunks/);
  assert.match(step(7), /gap_reviewer_binding/);
  assert.match(step(8), /every `high` finding of step 7/, 'the gaps join the one question batch');
  assert.match(step(8), /`기본값`, never a question/);
  assert.match(step(4), /Continue at step 9/);
  assert.match(step(9), /^9\. Classify each answer/);
  assert.match(step(8), /go to step 10/);
  assert.match(step(10), /^10\. Write what remains/);
  assert.match(step(10), /6\.1`–`6\.6/);
  assert.match(step(12), /go back to step 8 for the failing rows/);
  assert.doesNotMatch(guide, /step 6\b|8단계|9단계로|step 7 for/);
  const template = await read('.harness/internal-skills/requirements-fix/references/template.md');
  assert.match(template, /^### 6\.6 빈틈 검토$/m);
  assert.match(template, /\| GAP \| BIZ \| 영향 \| 추측해야 하는 것 \| 처리 \| 근거 \|/);
  assert.match(await read('.harness/internal-skills/requirements-fix/references/coverage.md'), /### 6\.6|`### 6\.6`/);
});

test('requirements-fix still inlines its references within the cap', () => {
  const blocks = referenceBlocks(sourceRoot, 'requirements');
  assert.ok(blocks.length, 'the references are inlined, not degraded to paths');
  const text = blocks.join('\n');
  assert.ok(Buffer.byteLength(text) <= MAX_INLINED_REFERENCE_BYTES, `${Buffer.byteLength(text)} bytes`);
  assert.match(text, /### 6\.6 빈틈 검토/);
  assert.ok(STAGE_REFERENCES['requirements'].length >= 2);
});

test('the finish instruction of the merged requirements stage relaunches it instead of asking for approval when the recheck fails', () => {
  const base = { status: 'completed', code: 'OK', stageId: 'requirements', executionId: 'bc-1', provider: 'codex' };
  assert.match(finishNext({ ...base, requirementsPresent: true }), /Ask whether to approve/);
  const verdict = { applies: true, ok: false, errors: [{}], notice_ko: '요구사항 문서가 현재 검증 기준을 충족하지 못해 요구사항 작성 단계를 먼저 다시 엽니다.' };
  const next = finishNext({ ...base, requirementsPresent: true, requirementsRecheck: verdict });
  assert.match(next, /Do not ask for the requirements approval yet/);
  assert.match(next, /harness.mjs next`: the runner relaunches requirements with the errors as feedback/);
  assert.match(next, /not a user revision/);
  assert.ok(next.includes(verdict.notice_ko));
  assert.match(finishNext({ ...base, provider: 'claude-code', requirementsPresent: true, requirementsRecheck: verdict }), /the runner relaunches requirements with the errors as feedback/);
  assert.match(finishNext({ ...base, requirementsPresent: true, requirementsRecheck: { applies: true, ok: true } }), /Ask whether to approve/);
});

test('Claude Code: the gap reviewer child of the running merged requirements worker is recorded by the real hook script, and the gate fails closed without it', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, specPath, runStage } = flow;
  const analysis = specPath('stakeholder-analysis.md');
  const requirements = specPath('requirements.md');
  await runStage('discover', { files: { [analysis]: '# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 업무 안의 변경\n' }, artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }], summary: '생략 판정' });
  const begun = await flow.beginStage('requirements');
  const executionId = begun.prepared.input.execution_id;
  // Shapes of a real worktree: the dispatch directory exists, the stage is running and bound, the orchestrator session is the event's session.
  await mkdir(join(workspace, '.io/runtime/claude-dispatch'), { recursive: true, mode: 0o700 });
  // The stage helpers assert Codex model bindings, so the workflow runs as Codex and is switched to the Claude Code provider here.
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.orchestrator_provider = 'claude-code';
  await writeFile(statePath, JSON.stringify(state));
  assert.equal(state.stages['requirements'].status, 'running');
  const hook = (event, agent_id, agent_type, extra = {}) => {
    const result = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, session_id: state.orchestrator_session_id, cwd: workspace, agent_id, agent_type, ...extra }) });
    assert.equal(result.status, 0, result.stderr);
  };
  const log = join(workspace, '.io/runtime/executions', executionId, 'subagents.jsonl');
  const gate = async () => {
    await mkdir(join(workspace, requirements, '..'), { recursive: true });
    await writeFile(join(workspace, analysis), '# Stakeholder 분석\n\n- 판정: 실행\n');
    await writeFile(join(workspace, requirements), inReaderLayout(doc(NONE)));
    writeContextMap(workspace, flow.planSetId);
    return evaluateRequirementsDocumentGate({ root: workspace, input: { ...begun.prepared.input, context: { ...begun.prepared.input.context, plan_set_id: flow.planSetId } }, envelope: { status: 'completed', code: 'OK' } });
  };
  // No log recorded the reviewer: Claude fails closed.
  const refused = await gate();
  assert.equal(refused.ok, false);
  assert.match(refused.errors[0].message, /No subagent hook log|recorded no finished/);
  // Another agent type is not resolved to the stage by the session; the gap reviewer is.
  hook('SubagentStart', 'child-x', 'code_researcher');
  await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' }, 'only the gap reviewer is resolved from the session');
  hook('SubagentStart', 'child-1', 'requirements_gap_reviewer');
  hook('SubagentStop', 'child-1', 'requirements_gap_reviewer', { last_assistant_message: JSON.stringify(output({ gaps: [{ biz: 'BIZ-01', gap: '삭제 뒤 댓글', why_it_changes_the_result: '남거나 사라진다', quote: '게시글 삭제' }] })) });
  const lines = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ event, agent_id, agent_type }) => [event, agent_id, agent_type]), [['SubagentStart', 'child-1', 'requirements_gap_reviewer'], ['SubagentStop', 'child-1', 'requirements_gap_reviewer']]);
  assert.match(lines[1].result, /삭제 뒤 댓글/);
  const missing = await gate();
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0].message, /returned 1 gap\(s\) for BIZ-01 but 6\.6 has 0 row/);
  hook('SubagentStart', 'child-2', 'requirements_gap_reviewer');
  hook('SubagentStop', 'child-2', 'requirements_gap_reviewer', { last_assistant_message: JSON.stringify(output()) });
  assert.equal((await gate()).ok, true, 'the later review found nothing and 6.6 says so');
  // A resumed reviewer stops again with a new answer: that follow-up is recorded, while a repeated call of the same stop is not.
  const followUp = JSON.stringify(output({ gaps: [{ biz: 'BIZ-01', gap: '삭제 뒤 댓글', why_it_changes_the_result: '남거나 사라진다', quote: '게시글 삭제' }] }));
  hook('SubagentStop', 'child-2', 'requirements_gap_reviewer', { last_assistant_message: followUp });
  hook('SubagentStop', 'child-2', 'requirements_gap_reviewer', { last_assistant_message: followUp });
  const stops = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.event === 'SubagentStop' && line.agent_id === 'child-2');
  assert.equal(stops.length, 2, 'the follow-up answer is recorded once, the duplicate call is not');
  assert.equal((await gate()).ok, false, 'the follow-up (latest) answer is the one the gate judges');
  // A background reviewer hands its JSON back through SubagentHandback and sends no final text.
  const handbackRows = (message) => `${JSON.stringify({ message: { role: 'assistant', content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message } }] } })}\n`;
  const handedPath = join(workspace, 'handback.jsonl');
  await writeFile(handedPath, handbackRows(JSON.stringify(output())));
  hook('SubagentStart', 'child-3', 'requirements_gap_reviewer');
  hook('SubagentStop', 'child-3', 'requirements_gap_reviewer', { last_assistant_message: '', agent_transcript_path: handedPath });
  const handed = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.event === 'SubagentStop' && line.agent_id === 'child-3');
  assert.equal(handed[0].result, JSON.stringify(output()), 'the handback message is the recorded result');
  assert.equal((await gate()).ok, true, 'the gate sees the verdict that came only through the handback');
  const emptyPath = join(workspace, 'empty.jsonl');
  await writeFile(emptyPath, `${JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })}\n`);
  hook('SubagentStart', 'child-4', 'requirements_gap_reviewer');
  hook('SubagentStop', 'child-4', 'requirements_gap_reviewer', { last_assistant_message: '', agent_transcript_path: emptyPath });
  const none = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.event === 'SubagentStop' && line.agent_id === 'child-4');
  assert.equal(none[0].result, '', 'a transcript with no handback records the empty message as before');
});

test('runner evidence: scope extends gaps need a 해당 없음 citing an existing NG-xx; old gaps without scope are within; layer findings clear with the quote', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-scope-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const stop = (result) => [{ event: 'SubagentStart', agent_id: 'r', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(result) }];
  const gate = async (requirements, result) => {
    await write('.io/runtime/executions/rf-1/subagents.jsonl', `${stop(result).map((event) => JSON.stringify(event)).join('\n')}\n`);
    await write('docs/specs/community/requirements.md', requirements);
    return evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  };
  const gap = (extra = {}) => ({ biz: 'BIZ-01', impact: 'high', gap: '결과 자동 반영', why_it_changes_the_result: '반영 여부가 갈린다', quote: '게시글 삭제', ...extra });
  const withNg = (text) => text.replace('- 포함:', '| ID | 구분 | 내용 | 근거 |\n|---|---|---|---|\n| NG-01 | 제외 | 자동 반영 | 요청 1줄 |\n\n- 포함:');
  const rowFor = (basis, judgment = '해당 없음') => doc(gapTable(['GAP-01', 'BIZ-01', 'high', '결과 자동 반영 여부', judgment, basis]));
  const extending = output({ gaps: [gap({ scope: 'extends' })] });
  assert.equal((await gate(withNg(rowFor('NG-01')), extending)).ok, true, 'settled by 해당 없음 citing NG-01');
  assert.equal((await gate(rowFor('NG-01'), extending)).ok, false, 'NG-01 is not a row of 6.1');
  assert.equal((await gate(withNg(rowFor('INV-03', '기본값')), extending)).ok, false, '기본값 cannot adopt an extends gap');
  const old = await gate(withNg(rowFor('NG-01')), output({ gaps: [gap()] }));
  assert.equal(old.ok, true, 'a gap without scope is within and an NG row settles it as before');
  assert.equal((await gate(doc(gapTable(['GAP-01', 'BIZ-01', 'high', '추측', '확정', 'INV-01'])), output({ gaps: [gap()] }))).ok, true, 'within behaves as before');
  const flagged = output({ out_of_layer: [{ id: 'INV-01', quote: '주문 내역 조회' }] });
  assert.match((await gate(doc(NONE), flagged)).errors[0].message, /another layer/);
  assert.equal((await gate(doc(NONE).replaceAll('주문 내역 조회', '주문 내역 확인'), flagged)).ok, true, 'the finding clears when the quote is gone');
});

test('a requirements stage that returns blocked PERMISSION_REQUIRED without the recorded gap review is sent back to run the reviewer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-perm-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const log = (...events) => write('.io/runtime/executions/rf-p/subagents.jsonl', `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  await write('docs/specs/community/requirements.md', doc(NONE));
  await log({ event: 'SubagentStart', agent_id: 'w1', agent_type: 'workflow_stage' });
  const gate = (envelope) => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-p', context: { plan_set_id: 'community' } }, envelope });
  const refused = await gate({ status: 'blocked', code: 'PERMISSION_REQUIRED' });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.errors.map(({ code }) => code), ['GAP_REVIEW_INCOMPLETE']);
  assert.match(refused.errors[0].message, /run requirements_gap_reviewer as GUIDE step 7\/11 requires/);
  assert.equal(await gate({ status: 'blocked', code: 'TOOL_UNAVAILABLE' }), null, 'other blocks pass through');
  await log({ event: 'SubagentStart', agent_id: 'r1', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'r1', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(output()) });
  assert.equal(await gate({ status: 'blocked', code: 'PERMISSION_REQUIRED' }), null, 'once the reviewer ran, a permission block is a real block');
});

test('a requirements stage that returns blocked INPUT_MISSING without the recorded verify run is sent back with the runner-owned paths (E2E finding 13)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-input-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const log = (...events) => write('.io/runtime/executions/rf-m/subagents.jsonl', `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  const input = { skill: 'requirements', execution_id: 'rf-m', context: { plan_set_id: 'community' } };
  await write('.io/community/requirements/rf-m/input.json', JSON.stringify(input));
  await write('docs/specs/community/requirements.md', doc(NONE));
  await write('.io/runtime/executions/rf-m/document-drafts/workspace/docs/specs/community/requirements.md', doc(NONE));
  const reviewer = (id, result) => [{ event: 'SubagentStart', agent_id: id, agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: id, agent_type: 'requirements_gap_reviewer', ...(result.unsupported ? { answers_fingerprint: answersFingerprint(new Map([['rf-m:1', '예']])) } : {}), result: JSON.stringify(result) }];
  await log({ event: 'SubagentStart', agent_id: 'w1', agent_type: 'workflow_stage' }, ...reviewer('r1', output()));
  await write('.io/runtime/executions/rf-m/answers.json', JSON.stringify([{ question_id: 'rf-m:1', answer: '예' }]));
  const gate = (envelope) => evaluateRequirementsDocumentGate({ root, input, envelope, draftExecutionId: 'rf-m' });
  const refused = await gate({ status: 'blocked', code: 'INPUT_MISSING' });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.errors.map(({ code }) => code), ['GAP_REVIEW_INCOMPLETE']);
  const message = refused.errors[0].message;
  assert.match(message, /owned by the runner/);
  assert.ok(message.includes(`input_path ${join(root, '.io/community/requirements/rf-m/input.json')}`), message);
  assert.ok(message.includes(`requirements_draft_path ${join(root, '.io/runtime/executions/rf-m/document-drafts/workspace/docs/specs/community/requirements.md')}`), message);
  assert.ok(message.includes(`answers_path ${join(root, '.io/runtime/executions/rf-m/answers.json')}`), message);
  assert.equal(await gate({ status: 'blocked', code: 'TOOL_UNAVAILABLE' }), null, 'other blocks pass through');
  await log({ event: 'SubagentStart', agent_id: 'w1', agent_type: 'workflow_stage' }, ...reviewer('r1', output()), ...reviewer('r2', { unsupported: [], conflicts: [] }));
  assert.equal(await gate({ status: 'blocked', code: 'INPUT_MISSING' }), null, 'with complete reviewer evidence an INPUT_MISSING block is a real block');
});

test('gap-rows helper writes exactly the non-미정 6.5 keys the gate matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gap-rows-'));
  try {
    const list = rows('lookup').concat([['BIZ-01', '결과', '추가', '미정', '-']]);
    const draft = join(dir, 'requirements.md');
    await writeFile(draft, doc(undefined, table65(list)));
    const out = join(dir, 'sub', 'rows.json');
    const run = spawnSync(process.execPath, [join(sourceRoot, '.harness/scripts/harness-requirements.mjs'), 'gap-rows', '--draft', draft, '--out', out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const written = JSON.parse(await readFile(out, 'utf8')).rows;
    const expected = rows('lookup').map(([b, axis, target]) => ({ biz: b, axis, target }));
    assert.deepEqual(written, expected);
    assert.equal(JSON.parse(run.stdout).count, expected.length);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('dependency gap reopen: the reviewer is told the gap and its ids, and completion needs every named id judged agreeing', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, specPath, runStage } = flow;
  const analysis = specPath('stakeholder-analysis.md');
  const requirements = specPath('requirements.md');
  await runStage('discover', { files: { [analysis]: '# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 업무 안의 변경\n' }, artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }], summary: '생략 판정' });
  const begun = await flow.beginStage('requirements');
  const executionId = begun.prepared.input.execution_id;
  await mkdir(join(workspace, '.io/runtime/claude-dispatch'), { recursive: true, mode: 0o700 });
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.orchestrator_provider = 'claude-code';
  await writeFile(statePath, JSON.stringify(state));
  const found = await findExecutionInput(workspace, executionId);
  const start = (id) => {
    const result = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SubagentStart', session_id: state.orchestrator_session_id, cwd: workspace, agent_id: id, agent_type: 'requirements_gap_reviewer' }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.doesNotMatch(start('plain'), /dependency gap|reopen_gap/, 'not a reopen: nothing added');

  const gapText = 'EX-52 keeps the previous version, but AC-83 says it is not searchable';
  const session = await resolveSkillSession(workspace, found.input.session_directory);
  await mkdir(resolve(workspace, session, 'gap'), { recursive: true });
  await writeFile(resolve(workspace, session, 'gap/result.json'), JSON.stringify({ status: 'blocked', result: { dependency_gap: gapText } }));
  const inputPath = join(found.workspace, found.path);
  await writeFile(inputPath, JSON.stringify({ ...found.input, input_refs: [...found.input.input_refs, { kind: 'dependency_gap_result', base: 'session', path: 'gap/result.json' }] }));
  const context = start('reopened');
  assert.ok(context.includes(gapText));
  assert.match(context, /Ids it names: EX-52, AC-83\./);

  await mkdir(join(workspace, requirements, '..'), { recursive: true });
  await writeFile(join(workspace, analysis), '# Stakeholder 분석\n\n- 판정: 실행\n');
  await writeFile(join(workspace, requirements), doc(NONE));
  const judge = async (reopen_gap) => {
    await writeFile(join(workspace, '.io/runtime/executions', executionId, 'subagents.jsonl'), `${[{ event: 'SubagentStart', agent_id: 'r', agent_type: 'requirements_gap_reviewer' }, { event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(output(reopen_gap ? { reopen_gap } : {})) }].map((event) => JSON.stringify(event)).join('\n')}\n`);
    return (await gapReviewEvidenceErrors({ root: workspace, executionId, requirements: doc(NONE), planSetId: state.plan_set_id })).filter(({ message }) => /reopened by a dependency gap/.test(message));
  };
  const ids = (ac) => [{ id: 'EX-52', agrees: true, evidence: 'x' }, { id: 'AC-83', agrees: ac, evidence: 'y' }];
  assert.match((await judge())[0].message, /no "reopen_gap" judgement[\s\S]*start a fresh requirements_gap_reviewer/);
  assert.match((await judge({ closed: false, ids: ids(false) }))[0].message, /not agreeing: AC-83/);
  assert.equal((await judge({ closed: true, ids: ids(true).slice(0, 1) })).length, 1, 'a named id left out is not closed');
  assert.deepEqual(await judge({ closed: true, ids: ids(true) }), []);
});

test('draft and verify run through the native wrapper in one call each and never overwrite the draft', async (t) => {
  const { workspace, specPath } = await consumerWorkflow(t, '게시글 조회 기능');
  const run = (script, args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8' });
  const launched = JSON.parse(run('harness-native-stage.mjs', ['launch', '--stage-id', 'discover']).stdout);
  const id = launched.execution_id, agent = 'bound-worker';
  const bind = spawnSync(launched.next.bind.replace('<agent_id>', agent), { cwd: workspace, encoding: 'utf8', shell: true });
  assert.equal(bind.status, 0, bind.stderr);
  const requirements = join(workspace, specPath('requirements.md'));
  await mkdir(join(requirements, '..'), { recursive: true });
  await writeFile(requirements, inReaderLayout(doc(undefined, table65(rows('lookup')))));
  const wrapped = (...args) => run('harness-native-command.mjs', ['--root', workspace, '--execution-id', id, '--agent-id', agent, '--', process.execPath, '.harness/scripts/harness-requirements.mjs', ...args, '--execution-id', id]);

  const first = wrapped('draft');
  assert.equal(first.status, 0, first.stderr);
  const { draft } = JSON.parse(first.stdout);
  assert.ok(draft.requirements_md.includes(join(id, 'document-drafts', 'workspace')));
  await writeFile(draft.requirements_md, `${await readFile(draft.requirements_md, 'utf8')}\n<!-- edited -->\n`);
  assert.deepEqual(JSON.parse(wrapped('draft').stdout).created, []);
  // A new feature has no requirements.md: the command starts it with the header and the request.
  {
    const kept = JSON.parse(wrapped('draft').stdout).draft.requirements_md, canonical = join(workspace, 'docs/specs', kept.split('/docs/specs/')[1]);
    const [draftText, published] = [await readFile(kept, 'utf8'), await readFile(canonical, 'utf8')];
    await rm(kept); await rm(canonical);
    assert.ok(JSON.parse(wrapped('draft').stdout).created.some((path) => path.endsWith('/requirements.md')));
    assert.match(await readFile(kept, 'utf8'), /^# 요구사항 명세\n[\s\S]*- 상태: draft\n[\s\S]*\n## 2\. 업무\n[\s\S]*\n> \S[\s\S]*$/);
    await writeFile(kept, draftText); await writeFile(canonical, published);
  }
  assert.match(await readFile(draft.requirements_md, 'utf8'), /<!-- edited -->/);

  const report = JSON.parse(wrapped('verify').stdout);
  assert.deepEqual(Object.keys(report.checks).filter((key) => key !== 'render'), ['requirements-fix', 'bounded-context']);
  assert.ok(report.gap_rows.out.endsWith(join(id, 'gap-review-rows.json')));
  assert.equal(JSON.parse(await readFile(report.gap_rows.out, 'utf8')).rows.length, report.gap_rows.count);
  assert.ok(report.gap_rows.count > 0);
  assert.equal(report.domain_sync_proposal.present, false);
  assert.match(report.next, /--no-domain-change/);

  const declared = JSON.parse(wrapped('verify', '--no-domain-change').stdout);
  assert.equal(declared.domain_sync_proposal.present, true);
  assert.deepEqual(JSON.parse(await readFile(declared.domain_sync_proposal.path, 'utf8')), { schema_version: 1, links: {}, changes: [] });

  const executionDirectory = join(declared.domain_sync_proposal.path, '..');
  const records = () => Promise.all(['gap-review-accepted.json', 'format-notes.jsonl'].map((name) => readFile(join(executionDirectory, name), 'utf8').catch(() => null)));
  const before = await records();
  const finalRun = wrapped('verify', '--final');
  const final = JSON.parse(finalRun.stdout);
  assert.equal(final.ready, false, finalRun.stderr);
  assert.equal(finalRun.status, 1);
  assert.equal(final.gap_review.status, 'missing');
  assert.equal(final.gap_review.carry, null);
  assert.ok(final.errors.length > 0);
  assert.ok(final.receive_command.includes(`receive --execution-id ${id} --agent-id '${agent}'`));
  assert.deepEqual(await records(), before);
});

test('an accepted gap review carries to a later run whose content fingerprint is equal, without a new reviewer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gap-review-carry-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const saved = async (id, name) => JSON.parse(await readFile(join(root, `.io/runtime/executions/${id}/${name}`), 'utf8'));
  const gate = (id) => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: id, context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  await write('.io/runtime/orchestrator/state.json', JSON.stringify({ orchestrator_provider: 'codex', stages: { requirements: { execution_id: 'rf-2', attempts: [{ execution_id: 'rf-1' }] } } }));
  const input = (id, context) => write(`.io/community/requirements/${id}/input.json`, JSON.stringify({ schema_version: 1, execution_id: id, skill: 'requirements', context: { stage_id: 'requirements', plan_set_id: 'community', ...context } }));
  await input('rf-1', {});
  await input('rf-2', { user_revision: true });
  await write('docs/specs/community/requirements.md', doc(NONE));
  await write('.io/runtime/executions/rf-1/subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(output()) })}\n`);
  assert.equal((await gate('rf-1')).ok, true);
  const accepted = await saved('rf-1', 'gap-review-accepted.json');
  assert.match(accepted.requirements_fingerprint.digest, /^[0-9a-f]{64}$/);
  const carry = () => carriedGapReview({ root, executionId: 'rf-2', requirements: settleUserSources(doc(NONE)) });
  const record = (value) => write('.io/runtime/executions/rf-1/gap-review-accepted.json', JSON.stringify(value));
  // Only the whole-document fingerprint can carry here: the per-BIZ ones are made to differ.
  const stale = { ...accepted, fingerprints: { ...accepted.fingerprints, common: 'x' } };
  await record(stale);
  assert.deepEqual(await carry(), { source_execution_id: 'rf-1', basis: 'content_unchanged', requirements_fingerprint: accepted.requirements_fingerprint });
  assert.equal((await saved('rf-2', 'gap-review-carried.json')).source_execution_id, 'rf-1');
  assert.equal((await gate('rf-2')).ok, true, 'the gate owes no new review');
  assert.equal(await carriedGapReview({ root, executionId: 'rf-2', requirements: `${doc(NONE)}\n추가 문장\n` }), null, 'changed content');
  const { requirements_fingerprint: omitted, ...older } = stale;
  await record(older);
  assert.equal(await carry(), null, 'an older record has no document fingerprint');
  await record(stale);
  await write('.io/runtime/executions/rf-2/answers.json', JSON.stringify([{ question_id: 'rf-2:1', answer: '예' }]));
  assert.equal(await carry(), null, 'user answers need the verify run');
});

test('a line the user dictated, old and new, needs no reviewer; any other change beside it does', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'user-worded-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const gate = (id) => evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: id, context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  await write('.io/runtime/orchestrator/state.json', JSON.stringify({ orchestrator_provider: 'codex', stages: { requirements: { execution_id: 'rf-2', attempts: [{ execution_id: 'rf-1' }] } } }));
  for (const [id, context] of [['rf-1', {}], ['rf-2', { user_revision: true }]]) await write(`.io/community/requirements/${id}/input.json`, JSON.stringify({ schema_version: 1, execution_id: id, skill: 'requirements', context: { stage_id: 'requirements', plan_set_id: 'community', ...context } }));
  await write('docs/specs/community/requirements.md', doc(NONE));
  await write('.io/runtime/executions/rf-1/subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify(output()) })}\n`);
  assert.equal((await gate('rf-1')).ok, true);
  const text = settleUserSources(doc(NONE)), old = text.split('\n').find((line) => /^\s*- INV-01 /.test(line)), before = lineText(old), after = `${before.split(' — ')[0]} 바로`;
  const edits = [{ before: old, after: old.replace(before, after) }], changed = text.replace(old, edits[0].after);
  const carry = (requirements) => carriedGapReview({ root, executionId: 'rf-2', requirements });
  await write('.io/runtime/executions/rf-2/feedback.json', JSON.stringify({ feedback: `"${before}"를 "${after}"로 바꿔` }));
  assert.equal(await carry(changed), null, 'nothing says yet that the user dictated it');
  assert.equal(recordUserEdits({ root, executionId: 'rf-2', edits }), 1);
  assert.equal((await carry(changed))?.basis, 'user_worded');
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-2', requirements: changed })).biz, []);
  const other = text.split('\n').find((line) => /^\s*- INV-02 /.test(line));
  assert.ok(other);
  assert.equal(await carry(changed.replace(other, other.replace(/ — /, ' 언제나 — '))), null, 'another rule changed too');
  await write('.io/runtime/executions/rf-2/feedback.json', JSON.stringify({ feedback: '더 빠르게 해' }));
  assert.equal(await carry(changed), null, 'the words are not in the request');
  await rm(join(root, '.io/runtime/executions/rf-2/feedback.json'));
  assert.equal(await carry(changed), null, 'no request and no passed gate');
  await write('.io/runtime/executions/rf-2/gap-review-accepted.json', '{}');
  assert.equal((await carry(changed))?.basis, 'user_worded', 'the runner drops the request of a finished stage');
  await rm(join(root, '.io/runtime/executions/rf-2/gap-review-accepted.json'));
  await rm(join(root, '.io/runtime/executions/rf-2/user-edits.json'));
  assert.equal(recordUserEdits({ root, executionId: 'rf-2', edits }), 0);
});

test('edits go in together or not at all', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'edits-')), files = { requirements: join(root, 'a.md'), review: join(root, 'b.md') };
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(files.requirements, '- 하나\n- 둘\n- 둘\n'); await writeFile(files.review, '| 가 |\n');
  assert.match(applyEdits({ files, edits: [{ before: '- 하나', after: '- 셋' }, { before: '- 둘', after: '' }] }).join(), /edits\[1\]: `before` stands 2 times/);
  assert.match(await readFile(files.requirements, 'utf8'), /^- 하나/);
  assert.deepEqual(applyEdits({ files, edits: [{ before: '- 하나', after: '- 값은 $& 그대로' }, { document: 'review', before: '| 가 |', after: '| 가 |\n| 나 |' }] }), []);
  assert.match(await readFile(files.requirements, 'utf8'), /^- 값은 \$& 그대로/);
  assert.equal(await readFile(files.review, 'utf8'), '| 가 |\n| 나 |\n');
});

test('a changed requirements document loses the change history of older documents at its finish; an unchanged one stays as approved', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'requirements-history-'));
  writeContextMap(root, 'community');
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = 'docs/specs/community/requirements.md', git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root }).status, 0);
  const text = inReaderLayout(doc(NONE)), heading = text.split('\n').find((line) => /^### BIZ-01/.test(line));
  const old = text.replace(heading, () => `${heading}\n\n- 출처·변경 이력:\n  - requirements-fix: 예전 규칙 INV-99를 고침`);
  assert.notEqual(old, text);
  await mkdir(join(root, path, '..'), { recursive: true });
  const finish = async (content) => {
    await writeFile(join(root, path), content);
    const verdict = await evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
    assert.equal(verdict.ok, true, JSON.stringify(verdict.errors));
    return readFile(join(root, path), 'utf8');
  };
  git('init', '-q');
  await finish(text); // settles the split layout, so that only the history differs below
  const split = await readFile(join(root, path), 'utf8');
  const committed = split.replace(heading, () => `${heading}\n\n- 출처·변경 이력:\n  - requirements-fix: 예전 규칙 INV-99를 고침`);
  await writeFile(join(root, path), committed);
  git('add', '-A'); git('commit', '-qm', 'approved');
  assert.equal(await finish(committed), committed);
  const changed = await finish(committed.replace('# 요구사항 명세', '# 요구사항 명세\n\n새 설명'));
  assert.match(changed, /새 설명/);
  assert.doesNotMatch(changed, /변경 이력|INV-99/);
});

test('the answer to a question continues the new document the asking run left in the workspace, not an empty one', async (t) => {
  const { workspace, specPath } = await consumerWorkflow(t, '정산 마감 기능');
  const run = (script, args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8' });
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: workspace }).status, 0);
  const id = JSON.parse(run('harness-native-stage.mjs', ['launch', '--stage-id', 'discover']).stdout).execution_id;
  const requirements = join(workspace, specPath('requirements.md'));
  await mkdir(join(requirements, '..'), { recursive: true });
  await writeFile(requirements, '# 요구사항 명세\n\n## 2. 업무\n\n### BIZ-01 정산 마감 (SD-01)\n\n- 업무 규칙:\n  - INV-01 [SC-01] 취소된 거래는 어떤 경우에도 월말 합계에서 반드시 빼고 계산한다\n');
  git('add', '-f', requirements); git('commit', '-q', '-m', 'former');
  const start = () => {
    const { draft } = JSON.parse(run('harness-requirements.mjs', ['draft', '--execution-id', id]).stdout);
    return { start: draft.start, file: draft.requirements_md };
  };
  const empty = start();
  assert.equal(empty.start, 'new', 'the committed former document is not continued');
  await rm(empty.file);
  await writeFile(requirements, '# 요구사항 명세\n\n## 2. 업무\n\n### BIZ-01 정산 마감 (SD-01)\n\n**목적**: 월말 합계 확정\n\n**주체**\n- 담당자: 마감 요청\n\n#### 흐름\n\n1. 담당자가 마감 요청\n\n#### 핵심 규칙\n\n##### INV-01 취소 거래 제외\n취소 거래 → 합계 제외\n');
  const next = start();
  assert.equal(next.start, 'continued');
  assert.match(await readFile(next.file, 'utf8'), /##### INV-01 취소 거래 제외/);
});
