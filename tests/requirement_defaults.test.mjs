import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bizBlocks, changedBizIds, checkRequirementsDocument, evaluateRequirementsDocumentGate, gapReviewDefaults, gapReviewScope, requirementsDefaults, requirementsFingerprints, ruleDigests } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { doc as kindDoc, gapTable, reviewed, NONE_66 as NONE } from './support/decision-fixtures.mjs';
import { writeContextMap } from './support/context-map.mjs';

const PLAN = 'community';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const messages = (verdict) => verdict.errors.map(({ message }) => message).join('\n');

async function setup(t, kind = 'settlement') {
  const root = await mkdtemp(join(tmpdir(), 'requirement-defaults-'));
  writeContextMap(root, PLAN);
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  // What the real hook records: the review, with the digests of the agent-decided rules of the draft it read.
  const review = (text, extra = {}) => write('.io/runtime/executions/rf-1/subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify({ ...reviewed(kind), ...extra }), fingerprints: requirementsFingerprints(text), defaults: Object.fromEntries(gapReviewDefaults(text).map(({ id, text: rule }) => [id, sha(rule)])) })}\n`);
  const gate = async (text) => {
    await write(`docs/specs/${PLAN}/requirements.md`, text);
    return evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: PLAN } }, envelope: { status: 'completed', code: 'OK' } });
  };
  return { root, write, review, gate };
}

test('the kind of an agent-decided rule, not the ranking of the reviewer, decides whether the user is asked', async (t) => {
  const { review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  assert.deepEqual(gapReviewDefaults(text).map(({ biz, id }) => [biz, id]), [['BIZ-01', 'INV-03']]);
  for (const kind of ['scoring', 'retention', 'automatic', 'exclusion']) {
    await review(text, { defaults: [{ id: 'INV-03', kind }] });
    const verdict = await gate(text);
    assert.equal(verdict.ok, false, kind);
    assert.match(messages(verdict), /INV-03 \([^)]+\) without asking[\s\S]*one question batch/);
  }
  for (const kind of ['failure', 'follows', 'display']) {
    await review(text, { defaults: [{ id: 'INV-03', kind }] });
    assert.equal((await gate(text)).ok, true, kind);
  }
  await review(text, { defaults: [] });
  assert.match(messages(await gate(text)), /did not classify[\s\S]*INV-03/, 'a rule left out of the classification is named');
});

test('a gap of a kind the user decides is high even when the reviewer ranked it low', async (t) => {
  const { review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: gapTable(['GAP-01', 'BIZ-01', 'low', '정산서를 언제까지 두는지', '기본값', '정산서는 지우지 않는다']) });
  const gap = (kind) => ({ biz: 'BIZ-01', impact: 'low', kind, gap: '정산서를 언제까지 두는지', why_it_changes_the_result: '남거나 사라진다', quote: '정산서' });
  await review(text, { gaps: [gap('display')] });
  assert.equal((await gate(text)).ok, true);
  await review(text, { gaps: [gap('retention')] });
  assert.match(messages(await gate(text)), /1 gap\(s\) of BIZ-01 high impact/);
});

test('a rule about how to build leaves the document or keeps only its outcome, and a repeated one is merged', async (t) => {
  const { review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  await review(text, { defaults: [{ id: 'INV-03', kind: 'design' }] });
  assert.match(messages(await gate(text)), /INV-03 say how to build it/);
  assert.equal((await gate(text.replace('환불된 거래는 합계에서 뺀다', '환불된 거래는 정산서에 보이지 않는다'))).ok, true, 'reduced to an outcome');
  await review(text, { defaults: [{ id: 'INV-03', kind: 'duplicate', covered_by: 'INV-01' }] });
  assert.match(messages(await gate(text)), /INV-03 \(INV-01\) repeat[\s\S]*### 공통 규칙/);
});

test('a decision of the discussion that the reviewer finds lost is corrected in the document, not asked again', async (t) => {
  const { review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  await review(text, { defaults: [{ id: 'INV-03', kind: 'failure' }], lost: [{ id: 'ISS-02', quote: '환불된 거래는 합계에서 뺀다', what: '환불은 따로 보인다' }] });
  assert.match(messages(await gate(text)), /ISS-02 of stakeholder-analysis\.md is not what "환불된 거래는 합계에서 뺀다" says[\s\S]*do not ask the user again/);
  assert.equal((await gate(text.replace('환불된 거래는 합계에서 뺀다', '환불된 거래는 정산서에 따로 보인다'))).ok, true);
  await review(text, { defaults: [{ id: 'INV-03', kind: 'failure' }], lost: [{ id: 'ISS-03', quote: null, what: '보관 기간' }] });
  assert.match(messages(await gate(text)), /ISS-03 of stakeholder-analysis\.md is missing/);
});

test('a default may be one sentence without a rule, in 6.5 and 6.6', () => {
  const check = (gaps, edit = (text) => text) => checkRequirementsDocument({ requirements: edit(kindDoc('lookup', { gaps })), stage: 'requirements-fix', complete: true }).errors.map(({ message }) => message);
  const row = (basis) => gapTable(['GAP-01', 'BIZ-01', 'low', '목록 정렬이 어떤지', '기본값', basis]);
  assert.deepEqual(check(row('최신 주문을 위에 둔다')), []);
  assert.equal(check(row('')).length, 1, 'an empty default still blocks');
  assert.equal(check(gapTable(['GAP-01', 'BIZ-01', 'low', '정렬', '확정', '최신 주문을 위에 둔다'])).length, 1, 'a settled row still cites a rule');
  const failure = (text) => text.replace(/(\| BIZ-01 \| 실패 \| [^|]+\|) 확정 \| [^|]+\|/, '$1 기본값 | 다시 시도하라고 알린다 |');
  assert.notEqual(failure(kindDoc('lookup', { gaps: NONE })), kindDoc('lookup', { gaps: NONE }));
  assert.deepEqual(check(NONE, failure), [], 'the failure axis too');
});

test('a common rule belongs to every BIZ that names it, and its change reopens the review of those only', () => {
  const base = kindDoc('lookup', { gaps: NONE });
  const own = /\n( *- EX-01 [^\n]*)/.exec(base)[1];
  const shared = base.replace(`${own}\n`, '').replace(/- 예외 시나리오:/, '- 공통 규칙: EX-01\n- 예외 시나리오: 없음 — 공통 규칙 EX-01을 따른다').replace('### BIZ-01', `### 공통 규칙\n\n${own.trim()}\n\n### BIZ-01`);
  assert.deepEqual(checkRequirementsDocument({ requirements: shared, stage: 'requirements-fix', complete: true }).errors, []);
  assert.ok(bizBlocks(shared.split('\n'))[0].defined.has('EX-01'));
  assert.ok(!bizBlocks(shared.replaceAll('공통 규칙: EX-01', '공통 규칙: 없음').replace('없음 — 공통 규칙 EX-01을 따른다', '없음 — 실패할 입력이 이 업무에 없다').split('\n'))[0].fields.get('공통 규칙').includes('EX-01'));
  assert.notEqual(requirementsFingerprints(shared).biz['BIZ-01'], requirementsFingerprints(shared.replace('EX-01 내역을', 'EX-01 주문 내역을')).biz['BIZ-01']);
  const twice = checkRequirementsDocument({ requirements: shared.replace('없음 — 공통 규칙 EX-01을 따른다', '\n  - EX-01 다른 실패를 알린다'), stage: 'requirements-fix', complete: true });
  assert.ok(twice.errors.some(({ code }) => code === 'BIZ_REQUIREMENT_DUPLICATE_ID'), 'one id, one rule');
});

test('the approval request groups the decisions by kind, and an earlier approval still hides what it covered', async (t) => {
  const { root, write, review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: gapTable(['GAP-01', 'BIZ-01', 'low', '제목 문구', '기본값', '제목에 정산 월을 넣는다']) });
  await write(`docs/specs/${PLAN}/requirements.md`, text);
  const plain = [...requirementsDefaults({ root, planSetId: PLAN })];
  assert.ok(plain.some((line) => line === 'BIZ-01 · 제목 문구: 제목에 정산 월을 넣는다'), plain.join('\n'));
  await write(`.io/runtime/orchestrator/requirements-approved-defaults-${PLAN}.json`, JSON.stringify([sha(plain[0])]));
  await review(text, { gaps: [{ biz: 'BIZ-01', impact: 'low', kind: 'display', gap: '제목 문구', why_it_changes_the_result: '제목', quote: '정산서' }], defaults: [{ id: 'INV-03', kind: 'failure' }] });
  assert.equal((await gate(text)).ok, true);
  const shown = requirementsDefaults({ root, planSetId: PLAN });
  assert.equal(shown.unchanged_count, 1, 'a label does not make an approved line new');
  assert.ok(shown.includes('[표시·문구] BIZ-01 · 제목 문구: 제목에 정산 월을 넣는다'), shown.join('\n'));
});

test('a review recorded before the classification does not settle a BIZ with agent-decided rules; one recorded with it does', async (t) => {
  const { root, review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  await review(text);
  assert.equal((await gate(text)).ok, true);
  const path = join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json');
  const accepted = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(accepted.biz['BIZ-01'].defaults, [{ id: 'INV-03', kind: 'display' }]);
  assert.deepEqual(await changedBizIds({ root, executionId: 'rf-1', requirements: text }), []);
  await rm(join(root, '.io/runtime/executions/rf-1/subagents.jsonl'));
  delete accepted.biz['BIZ-01'].defaults;
  await writeFile(path, JSON.stringify(accepted));
  assert.deepEqual(await changedBizIds({ root, executionId: 'rf-1', requirements: text }), ['BIZ-01']);
});

test('an unchanged document the user asked to run again is classified once; a run Harness opened leaves it alone', async (t) => {
  const { root, write, review, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  await write(`docs/specs/${PLAN}/requirements.md`, text);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x');
  const { splitRequirements, writeSplitRequirements } = await import('../.harness/src/workflow/requirements-review.mjs');
  writeSplitRequirements(root, PLAN); git('add', '.'); git('commit', '-qm', 'split', '--allow-empty');
  const committed = await readFile(join(root, `docs/specs/${PLAN}/requirements.md`), 'utf8');
  assert.equal(splitRequirements(text, null).requirements, committed);
  await write('.io/runtime/orchestrator/state.json', JSON.stringify({ orchestrator_provider: 'codex', stages: { requirements: { execution_id: 'rf-1', attempts: [] } } }));
  const opened = (context) => write('.io/community/requirements/rf-1/input.json', JSON.stringify({ schema_version: 1, execution_id: 'rf-1', skill: 'requirements', context: { stage_id: 'requirements', plan_set_id: PLAN, ...context } }));
  await write('.io/runtime/executions/rf-1/subagents.jsonl', `${JSON.stringify({ event: 'SubagentStart', agent_id: 'w', agent_type: 'workflow_stage' })}\n`);
  await opened({});
  assert.equal((await gate(committed)).ok, true, 'opened by Harness');
  await opened({ user_revision: true });
  const asked = await gate(committed);
  assert.equal(asked.ok, false);
  assert.match(messages(asked), /Run the independent gap review|gap review/);
  const full = `${committed}\n${await readFile(join(root, `docs/specs/${PLAN}/requirements-review.md`), 'utf8')}`;
  await review(full, { defaults: [{ id: 'INV-03', kind: 'display' }] });
  assert.equal((await gate(committed)).ok, true, 'classified, and nothing for the user to decide');
});

// ---- what a review leaves standing ---------------------------------------------------------------------------------------------

const BY = { '입력·출처': 'INV-01', '결과': 'AC-01', '대상 판정': 'INV-03', '실패': 'EX-01', '중복·재실행': 'INV-04', '권한·공개': 'INV-02' };
const named = (kind, over = {}) => reviewed(kind).rows.map((row) => ({ ...row, ...(BY[row.axis] ? { by: [BY[row.axis]], why: `${BY[row.axis]}이 ${row.axis}을 정한다` } : {}), ...(over[row.axis] ?? {}) }));
const digests = (text) => ({ fingerprints: requirementsFingerprints(text), rules: ruleDigests(text), defaults: Object.fromEntries(gapReviewDefaults(text).map(({ id, text: rule }) => [id, sha(rule)])) });
const stop = (text, result, extra = {}) => JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', ...digests(text), ...extra, result: JSON.stringify({ gaps: [], missing_inputs: [], ...result }) });
const log = (write, ...records) => write('.io/runtime/executions/rf-1/subagents.jsonl', `${records.join('\n')}\n`);

test('an answer that keeps the present text owes no review, and the same text keeps its first kind', async (t) => {
  const { root, write, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: gapTable(['GAP-01', 'BIZ-01', 'low', '환불 처리', '기본값', 'INV-03']) });
  const first = stop(text, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'failure' }] });
  await log(write, first);
  const answered = text.replace('| 대상 판정 | 전체 | 기본값 |', '| 대상 판정 | 전체 | 확정 |').replace('| 환불 처리 | 기본값 |', '| 환불 처리 | 확정 |');
  assert.notEqual(answered, text);
  assert.deepEqual(await gapReviewScope({ root, executionId: 'rf-1', requirements: answered }), { biz: [], rows: [], defaults: [], changed_ids: [] });
  // Reviewed again anyway, another kind for the same text asks the user nothing new.
  await log(write, first, stop(text, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'scoring' }] }));
  assert.equal((await gate(text)).ok, true, messages(await gate(text)));
  // A new text is classified anew.
  const changed = text.replace('환불된 거래는 합계에서 뺀다', '환불된 거래도 합계에 넣는다');
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-1', requirements: changed })).defaults.map(({ id }) => id), ['INV-03']);
  await log(write, first, stop(changed, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'scoring' }] }));
  assert.match(messages(await gate(changed)), /INV-03 \([^)]+\) without asking/);
});

test('a changed rule reopens only the rows that rest on it, and the other rows keep their judgement', async (t) => {
  const { root, write, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  const first = stop(text, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'display' }] });
  await log(write, first);
  const changed = text.replace('원장을 읽지 못하면 그 달을 마감하지 않고', '원장을 읽지 못하면 다음 날 다시 읽고');
  const scope = await gapReviewScope({ root, executionId: 'rf-1', requirements: changed });
  assert.deepEqual([scope.biz, scope.rows.map(({ axis }) => axis), scope.defaults, scope.changed_ids], [['BIZ-01'], ['실패'], [], ['EX-01']]);
  await log(write, first, stop(changed, { rows: named('settlement').filter(({ axis }) => axis === '실패') }, { reviewed_biz: ['BIZ-01'] }));
  const verdict = await gate(changed);
  assert.equal(verdict.ok, true, messages(verdict));
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-1', requirements: changed })).biz, [], 'nothing left');
  const accepted = JSON.parse(await readFile(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json'), 'utf8'));
  assert.equal(accepted.biz['BIZ-01'].rows.length, 8, 'the record holds every row, reviewed now or before');
  assert.deepEqual(accepted.biz['BIZ-01'].defaults, [{ id: 'INV-03', kind: 'display' }]);
});

test('a rule changed without a row resting on it still owes a look for gaps, once', async (t) => {
  const { root, write } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  const first = stop(text, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'display' }] });
  await log(write, first);
  const added = text.replace('- 예외 시나리오:', '  - INV-05 정산서는 월말에 한 번 보낸다 — 출처: answers.json `q:9`\n- 예외 시나리오:');
  const scope = await gapReviewScope({ root, executionId: 'rf-1', requirements: added });
  assert.deepEqual([scope.biz, scope.rows, scope.changed_ids], [['BIZ-01'], [], ['INV-05']]);
  await log(write, first, stop(added, { rows: [] }, { reviewed_biz: ['BIZ-01'] }));
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-1', requirements: added })).biz, []);
  await log(write, first, stop(added, { rows: [] }, { reviewed_biz: ['BIZ-02'] }));
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-1', requirements: added })).biz, ['BIZ-01'], 'a review of another BIZ does not count');
});

test('a row that names no rule, or shares a pasted reason with rows other rules answer, is not judged', async (t) => {
  const { root, write, gate } = await setup(t);
  const text = kindDoc('settlement', { gaps: NONE });
  const run = async (over) => { await log(write, stop(text, { rows: named('settlement', over), defaults: [{ id: 'INV-03', kind: 'display' }] })); return gate(text); };
  assert.equal((await run({})).ok, true, 'rows marked 해당 없음 need no rule');
  const pasted = { why: '규칙이 이 축을 정한다' };
  await rm(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json')); // the pass above settled the document
  const verdict = await run({ '결과': pasted, '권한·공개': pasted });
  assert.equal(verdict.errors.length, 1, 'one message for the BIZ');
  assert.match(messages(verdict), /BIZ-01 "결과" \(대상 전체\), "권한·공개" \(대상 전체\)[\s\S]*2 of them came back unjudged/);
  assert.deepEqual((await gapReviewScope({ root, executionId: 'rf-1', requirements: text })).rows.map(({ axis }) => axis), ['결과', '권한·공개'], 'only those are asked again');
  assert.match(messages(await run({ '실패': { by: [] } })), /"실패"[\s\S]*1 of them came back unjudged/);
  assert.equal((await run({ '실패': { by: ['EX-77'] } })).ok, false, 'an id of nowhere');
  assert.equal((await run({ '결과': { ...pasted, by: ['AC-01', 'INV-02'] }, '권한·공개': pasted })).ok, true, 'rows the same rule answers may share a reason');
});

test('an input named as missing with low impact is filled in without another reviewer', async (t) => {
  const { root, write, gate } = await setup(t);
  const before = kindDoc('settlement', { gaps: NONE });
  const scope = async (text) => (await gapReviewScope({ root, executionId: 'rf-1', requirements: text })).biz;
  const review = (impact) => log(write, stop(before, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'display' }], missing_inputs: [{ biz: 'BIZ-01', target: '환율표', impact, why: '출처가 없다' }] }));
  const last = before.split('\n').findLast((line) => line.startsWith('| BIZ-01 | 보존·되돌림'));
  const filled = before.replace(last, `${last}\n| BIZ-01 | 입력·출처 | 환율표 | 확정 | INV-01 |\n| BIZ-01 | 실패 | 환율표 | 확정 | EX-01 |`);
  await review('low');
  assert.match(messages(await gate(before)), /named the input "환율표"/, 'the rows are still owed');
  assert.deepEqual(await scope(filled), []);
  const verdict = await gate(filled);
  assert.equal(verdict.ok, true, messages(verdict));
  await rm(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json'));
  assert.deepEqual(await scope(filled.replace('같은 달을 다시', '같은 달을 두 번')), ['BIZ-01'], 'another rule changed too');
  await review('high');
  assert.deepEqual(await scope(filled), ['BIZ-01']);
});

test('when only low findings are left, their correction needs no other reviewer', async (t) => {
  const { root, write, gate } = await setup(t);
  const gap = (impact) => ({ biz: 'BIZ-01', impact, kind: 'failure', gap: '원장의 일부만 읽힌 경우', why_it_changes_the_result: '마감이 달라진다', quote: '원장' });
  const row = (impact) => gapTable(['GAP-01', 'BIZ-01', impact, '원장의 일부만 읽힌 경우', '확정', 'EX-01']);
  const before = kindDoc('settlement', { gaps: NONE });
  const scope = async (text) => (await gapReviewScope({ root, executionId: 'rf-1', requirements: text })).biz;
  const fix = (text) => text.replace('원장을 읽지 못하면 그 달을', '원장을 일부라도 읽지 못하면 그 달을');
  const review = (impact, more = {}) => log(write, stop(before, { rows: named('settlement'), defaults: [{ id: 'INV-03', kind: 'display' }], gaps: [gap(impact)], ...more }));
  await review('low');
  const fixed = fix(kindDoc('settlement', { gaps: row('low') }));
  assert.deepEqual(await scope(fixed), []);
  const verdict = await gate(fixed);
  assert.equal(verdict.ok, true, messages(verdict));
  await rm(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json'));
  assert.deepEqual(await scope(fixed.replace('같은 달을 다시', '같은 달을 두 번')), ['BIZ-01'], 'another rule changed too');
  assert.deepEqual(await scope(fixed.replace('- 예외 시나리오:', '  - INV-05 정산서는 한 달 뒤 지운다 — 출처: 요청 해석(에이전트 제안)\n- 예외 시나리오:').replace('| 확정 | EX-01 |\n\n', '| 확정 | EX-01 |\n')), ['BIZ-01'], 'a new rule of the agent has no kind yet');
  await review('low', { gaps: [], rows: named('settlement', { '실패': { answered: false, by: [] } }) });
  assert.deepEqual(await scope(fix(before).replace('금액은 원장에 기록된 거래에서', '금액은 원장에 확정된 거래에서')), [], 'the rule about the same input belongs to the correction');
  await review('high');
  assert.deepEqual(await scope(fix(kindDoc('settlement', { gaps: row('high') }))), ['BIZ-01'], 'a high finding is read again');
  await review('low', { lost: [{ id: 'INV-01', quote: '원장', what: '빠짐' }] });
  assert.deepEqual(await scope(fixed), ['BIZ-01'], 'so is a lost decision');
});
