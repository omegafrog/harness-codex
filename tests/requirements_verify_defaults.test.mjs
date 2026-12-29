import './support/trusted-codex-home.mjs';
import { settleUserSources } from '../.harness/src/workflow/stage-answers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answersFingerprint, changedBizIds, evaluateRequirementsDocumentGate, recordApprovedRequirementsDefaults, requirementsDefaults, requirementsFingerprints } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { compactFinished } from '../.harness/src/workflow/stage-cli.mjs';
import { writeContextMap } from './support/context-map.mjs';

const ITEMS = ['입력·출처', '결과', '대상 판정', '대상 없음', '실패', '중복·재실행', '권한·공개', '보존·되돌림'];
const OPEN = '대상 없음';
const resourceOf = (item) => item === '입력·출처' || item === '실패' ? '목록' : '전체';
const BIZ = `### BIZ-01 월별 정산 (SD-01)

- 상태: fixed
- 정상 시나리오:
  1. SC-01 담당자가 월별 정산 목록을 본다
- 업무 규칙:
  - INV-01 정산은 확정된 거래만 센다 — 출처: answers.json \`rf-1:1\`
  - INV-02 마감 뒤에는 수정할 수 없다 — 출처: 요청 해석(에이전트 제안)
- 예외 시나리오:
  - EX-01 거래가 없으면 항목을 표시하지 않는다 — 출처: answers.json \`rf-1:1\`
- 완료 조건:
  - AC-01 [SC-01] 확정된 거래가 보인다
`;
const display = (empty = ['확정', 'INV-01']) => `\n### 6.5 업무 결정 점검\n\n| BIZ | 축 | 대상 | 판정 | 근거 |\n|---|---|---|---|---|\n${ITEMS.map((item) => `| BIZ-01 | ${item} | ${resourceOf(item)} | ${item === OPEN ? empty.join(' | ') : `확정 | ${item === '실패' ? 'EX-01' : 'INV-01'}`} |`).join('\n')}\n`;
const NONE = '\n### 6.6 빈틈 검토\n\n없음 — 검토자가 실행됐고 남은 추측이 없다\n';
const doc = (extra = '', empty) => `# 요구사항 명세\n\n- 상태: fixed\n\n## 2. 업무\n\n${BIZ}\n## 6. 공통\n\n### 6.1 범위·비목표\n\n- 포함: 정산\n${display(empty)}${extra || NONE}`;
const DEFAULTS = [{ id: "INV-02", kind: "follows" }];
const ROWS = ITEMS.map((item) => ({ biz: 'BIZ-01', axis: item, target: resourceOf(item), answered: true, why: '답한다' }));
const FUTURE = '2999-01-01T00:00:00.000Z';
const AFP = answersFingerprint(new Map([['rf-1:1', '확정된 거래만 센다']]));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'verify-defaults-'));
  writeContextMap(root, 'settle');
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = 'settle';
  const write = async (path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
  const stops = (...results) => write('.io/runtime/executions/rf-1/subagents.jsonl', `${results.map(({ result, at, fp }, index) => JSON.stringify({ event: 'SubagentStop', agent_id: `r${index}`, agent_type: 'requirements_gap_reviewer', result: JSON.stringify(result), ...(at ? { recorded_at: at } : {}), ...(fp ? { answers_fingerprint: fp } : {}) })).join('\n')}\n`);
  const answer = () => write('.io/runtime/executions/rf-1/decision-answers.json', JSON.stringify([{ question_id: 'rf-1:1', answer: '확정된 거래만 센다' }]));
  const gate = async (requirements) => {
    await write(`docs/specs/${plan}/requirements.md`, requirements);
    return evaluateRequirementsDocumentGate({ root, input: { skill: 'requirements', execution_id: 'rf-1', context: { plan_set_id: plan } }, envelope: { status: 'completed', code: 'OK' } });
  };
  return { root, plan, write, stops, answer, gate };
}
const main = { rows: ROWS, gaps: [], missing_inputs: [], defaults: DEFAULTS };
const messages = (verdict) => verdict.errors.map((error) => error.message).join('\n');

test('verify run is required after the latest answer and its findings must be fixed in the document', async (t) => {
  const { stops, answer, gate } = await setup(t);
  await stops({ result: main });
  assert.equal((await gate(doc())).ok, true, 'no answers: no verify needed');
  await answer();
  const none = await gate(doc());
  assert.equal(none.ok, false);
  assert.match(messages(none), /must verify the result once in mode verify/);
  await stops({ result: main }, { result: { unsupported: [], conflicts: [] }, fp: 'other-answers' });
  assert.equal((await gate(doc())).ok, false, 'a verify run of other answers does not count');
  await stops({ result: main }, { result: { unsupported: [], conflicts: [] }, fp: AFP });
  assert.equal((await gate(doc())).ok, true, 'a clean verify run after the answer');
  await stops({ result: main }, { result: 'not json at all', fp: AFP });
  assert.equal((await gate(doc())).ok, false, 'invalid JSON is no verify run');

  const unsupported = { unsupported: [{ id: 'INV-01', quote: '확정된 거래만 센다', why: '답에 없는 조건' }], conflicts: [] };
  await stops({ result: main }, { result: unsupported, fp: AFP });
  assert.match(messages(await gate(doc())), /attributed to a user answer that the answer does not say/);
  const fixed = doc().replace('INV-01 정산은 확정된 거래만 센다', 'INV-01 정산은 거래를 센다');
  assert.equal((await gate(fixed)).ok, true, 'the unsupported quote is gone');

  const conflict = { unsupported: [], conflicts: [{ ids: ['INV-01', 'INV-02'], quotes: ['확정된 거래만 센다', '마감 뒤에는 수정할 수 없다'], why: '충돌' }] };
  await stops({ result: main }, { result: conflict, fp: AFP });
  assert.match(messages(await gate(doc())), /cannot both hold/);
  assert.equal((await gate(doc().replace('INV-02 마감 뒤에는 수정할 수 없다', 'INV-02 마감 뒤에는 관리자만 수정한다'))).ok, true, 'one quote removed');
  await stops({ result: main }, { result: { unsupported: [], conflicts: [{ ids: ['INV-01'], quotes: [], why: '충돌' }] }, fp: AFP });
  assert.equal((await gate(doc())).ok, false, 'a conflict without quotes cannot be shown fixed');
});

test('old reviewer records without impact count as high; low may become a 기본값', async (t) => {
  const { stops, gate } = await setup(t);
  const open = (impact) => ({ rows: ROWS.map((row) => row.axis === OPEN ? { ...row, answered: false, ...(impact ? { impact } : {}) } : row), gaps: [], missing_inputs: [], defaults: DEFAULTS });
  const asDefault = doc('', ['기본값', 'INV-02']);
  await stops({ result: open(undefined) });
  assert.equal((await gate(asDefault)).ok, false, 'no impact: high, a 기본값 does not settle it');
  assert.match(messages(await gate(asDefault)), /impact high/);
  await stops({ result: open('high') });
  assert.equal((await gate(asDefault)).ok, false);
  await stops({ result: open('low') });
  assert.equal((await gate(asDefault)).ok, true, 'low impact may be a 기본값');
  await stops({ result: { rows: ROWS, gaps: [{ biz: 'BIZ-01', gap: '마감 뒤 수정', why_it_changes_the_result: '수정 가능 여부', quote: '마감 뒤' }], missing_inputs: [] } });
  assert.match(messages(await gate(doc())), /high impact/, 'a gap without impact needs a high 6.6 row');
});

test('requirementsDefaults lists 기본값 decisions and the completion output carries defaults_ko', async (t) => {
  const { root, plan, write } = await setup(t);
  await write(`docs/specs/${plan}/requirements.md`, doc());
  assert.deepEqual(requirementsDefaults({ root, planSetId: plan }), ['에이전트가 임의로 정한 규칙: INV-02 마감 뒤에는 수정할 수 없다']);
  assert.deepEqual(requirementsDefaults({ root, planSetId: 'missing' }), []);
  // E2E 2026-12-09 finding 23: the agent rule is shown whole, never clipped mid-word.
  const long = '마감 뒤에는 작성자와 관리자 모두 수정할 수 없고 삭제도 할 수 없으며 기록은 감사 목적으로 그대로 보존한다';
  await write(`docs/specs/${plan}/requirements.md`, doc().replace('마감 뒤에는 수정할 수 없다', long));
  assert.deepEqual(requirementsDefaults({ root, planSetId: plan }), [`에이전트가 임의로 정한 규칙: INV-02 ${long}`]);

  const gap = '\n### 6.6 빈틈 검토\n\n| GAP | BIZ | 추측해야 하는 것 | 처리 | 근거 |\n|---|---|---|---|---|\n| GAP-01 | BIZ-01 | 마감 시각 | 기본값 | INV-02 |\n';
  await write(`docs/specs/${plan}/requirements.md`, doc(gap, ['기본값', 'INV-02']));
  const list = requirementsDefaults({ root, planSetId: plan });
  // INV-02 is cited by the 6.5 decision, the 6.6 gap and its own agent source: it is shown once, at its first decision.
  assert.deepEqual(list, ['BIZ-01 · 대상 없음: INV-02 마감 뒤에는 수정할 수 없다'], list.join('\n'));
  assert.ok(list.every((line) => !line.includes('출처:')), 'the source tail is stripped');

  const envelope = { status: 'completed', code: 'OK', result: {} };
  const out = compactFinished({ envelope, stageId: 'requirements', executionId: 'bc-1', requirementsPresent: true, requirementsDefaults: list });
  assert.deepEqual(out.defaults_ko, list);
  assert.match(out.next, /묻지 않고 정한 것/);
  assert.match(out.next, /defaults_ko/);
  const empty = compactFinished({ envelope, stageId: 'requirements', executionId: 'bc-1', requirementsPresent: true, requirementsDefaults: [] });
  assert.equal('defaults_ko' in empty, false);
  assert.doesNotMatch(empty.next, /묻지 않고 정한 것/);
});

test('a later requirements approval lists only defaults that are new or changed since the approved set', async (t) => {
  const { root, plan, write } = await setup(t);
  const path = `docs/specs/${plan}/requirements.md`;
  await write(path, doc());
  const first = requirementsDefaults({ root, planSetId: plan });
  assert.equal(first.length, 1);
  assert.equal(first.unchanged_count, 0);
  recordApprovedRequirementsDefaults({ root, planSetId: plan });

  const same = requirementsDefaults({ root, planSetId: plan });
  assert.deepEqual([...same], []);
  assert.equal(same.unchanged_count, 1);
  const envelope = { status: 'completed', code: 'OK', result: {} };
  const out = compactFinished({ envelope, stageId: 'requirements', executionId: 'bc-2', requirementsPresent: true, requirementsDefaults: same });
  assert.equal('defaults_ko' in out, false);
  assert.equal(out.defaults_unchanged_count, 1);
  assert.match(out.next, /1 identical decision\(s\).*already approved and are omitted/);

  await write(path, doc().replace('마감 뒤에는 수정할 수 없다', '마감 뒤에는 관리자만 수정한다'));
  const changed = requirementsDefaults({ root, planSetId: plan });
  assert.deepEqual([...changed], ['에이전트가 임의로 정한 규칙: INV-02 마감 뒤에는 관리자만 수정한다']);
  assert.equal(changed.unchanged_count, 0);
});

test('requirementsDefaults drops an agent hotspot whose target rule was later settled by a user answer', async (t) => {
  const { root, plan, write } = await setup(t);
  const hs = (id) => `\n## 5. 핫스팟\n\n| HS | 질문 | 관련 BIZ | 상태 | 결정 | 출처 |\n|---|---|---|---|---|---|\n| HS-01 | 누가 받는가 | BIZ-01 | 해결 | 모두 → ${id} | 요청 해석(에이전트 제안) |\n`;
  await write(`docs/specs/${plan}/requirements.md`, doc(hs('INV-01')));
  assert.deepEqual(requirementsDefaults({ root, planSetId: plan }), ['에이전트가 임의로 정한 규칙: INV-02 마감 뒤에는 수정할 수 없다'], 'INV-01 cites answers.json');
  await write(`docs/specs/${plan}/requirements.md`, doc(hs('INV-02')));
  assert.deepEqual(requirementsDefaults({ root, planSetId: plan }), ['BIZ-01 · 누가 받는가: 모두 → INV-02'], 'INV-02 is a genuine default, shown once');
});

test('requirementsDefaults also lists agent-proposed rules and 6.1 exclusions as labelled lines', async (t) => {
  const { root, plan, write } = await setup(t);
  const body = doc();
  await write(`docs/specs/${plan}/requirements.md`, body.replace('- 포함:', '- 제외: 실험 결과를 운영 설정에 자동 반영\n- 포함:'));
  const list = requirementsDefaults({ root, planSetId: plan });
  assert.ok(list.includes('이번 범위에서 뺀 것: 실험 결과를 운영 설정에 자동 반영'), list.join('\n'));
  assert.ok(list.some((line) => /^에이전트가 임의로 정한 규칙: (INV|EX)-\d+ /.test(line)), list.join('\n'));
  const out = compactFinished({ envelope: { status: 'completed', code: 'OK', result: {} }, stageId: 'requirements', executionId: 'bc-1', requirementsPresent: true, requirementsDefaults: list });
  assert.match(out.next, /에이전트가 임의로 정한 규칙/);
  assert.match(out.next, /이번 범위에서 뺀 것/);
});

test('requirementsDefaults lists NG rows of a 6.1 table', async (t) => {
  const { root, plan, write } = await setup(t);
  const table = '| ID | 구분 | 내용 | 근거 |\n|---|---|---|---|\n| - | 포함 | 업무 | 요청 |\n| NG-01 | 제외 | 자동 반영 | 요청 3줄 |\n';
  await write(`docs/specs/${plan}/requirements.md`, doc().replace(/- 포함: [^\n]*\n/, table));
  const list = requirementsDefaults({ root, planSetId: plan });
  assert.ok(list.includes('이번 범위에서 뺀 것: NG-01 자동 반영'), list.join('\n'));
});

test('requirementsDefaults shows each rule once across decisions, gaps, hotspots and agent rules', async (t) => {
  const { root, plan, write } = await setup(t);
  const gap = '\n### 6.6 빈틈 검토\n\n| GAP | BIZ | 추측해야 하는 것 | 처리 | 근거 |\n|---|---|---|---|---|\n| GAP-01 | BIZ-01 | 마감 시각 | 기본값 | INV-02 |\n| GAP-02 | BIZ-01 | 마감 뒤 처리 | 기본값 | INV-02 |\n';
  await write(`docs/specs/${plan}/requirements.md`, doc(gap, ['기본값', 'INV-02']));
  const list = requirementsDefaults({ root, planSetId: plan });
  const shown = list.flatMap((line) => line.match(/\b(?:INV|EX)-\d+\b/g) ?? []);
  assert.deepEqual(shown, ['INV-02'], list.join('\n'));
});

test('answers of attempts older than the latest user revision do not demand a verify run', async (t) => {
  const { root, write, stops, gate } = await setup(t);
  const state = (revStart) => write('.io/runtime/orchestrator/state.json', JSON.stringify({ stages: { 'requirements-fix': { attempts: [{ execution_id: 'old-1', started_at: '2000-01-01T00:00:00.000Z' }, { execution_id: 'rf-1', started_at: revStart }] } } }));
  await state('2001-01-01T00:00:00.000Z');
  await write('.io/settle/requirements/rf-1/input.json', JSON.stringify({ skill: 'requirements', execution_id: 'rf-1', context: { user_revision: true } }));
  await write('.io/runtime/executions/old-1/decision-answers.json', JSON.stringify([{ question_id: 'old-1:1', answer: '확정된 거래만 센다' }]));
  await stops({ result: main });
  assert.equal((await gate(doc())).ok, true, 'old chain answers are ignored');
  await write('.io/runtime/executions/rf-1/decision-answers.json', JSON.stringify([{ question_id: 'rf-1:1', answer: '확정된 거래만 센다' }]));
  assert.match(messages(await gate(doc())), /must verify the result once in mode verify/);
});

// Two BIZ: BIZ-02 is BIZ-01 with its own ids, so a revision can change one of them.
const renumber = (text) => text.replace(/BIZ-01/g, 'BIZ-02').replace(/(INV|EX|AC|SC)-0(\d)/g, '$1-1$2').replace(/rf-1:1/g, 'rf-1:2');
const two = (rule = '정산은 확정된 거래만 센다', rule2 = '정산은 확정된 거래만 센다') => {
  const one = doc().replace('정산은 확정된 거래만 센다', rule);
  const biz2 = renumber(BIZ).replace('정산은 확정된 거래만 센다', rule2);
  const rows2 = display().split('\n').filter((line) => line.startsWith('| BIZ-01')).map(renumber).join('\n');
  return one.replace('## 6. 공통', `${biz2}\n## 6. 공통`).replace(/(\| BIZ-01 \| 보존·되돌림[^\n]*\n)/, `$1${rows2}\n`);
};
const ROWS2 = ROWS.map((row) => ({ ...row, biz: 'BIZ-02' }));
const chainSetup = async (t) => {
  const ctx = await setup(t);
  await ctx.write('.io/runtime/orchestrator/state.json', JSON.stringify({ stages: { 'requirements-fix': { attempts: [{ execution_id: 'old-1' }, { execution_id: 'rf-1' }] } } }));
  await ctx.write('.io/settle/requirements/rf-1/input.json', JSON.stringify({ skill: 'requirements', execution_id: 'rf-1', context: { user_revision: true } }));
  const log = (id, ...records) => ctx.write(`.io/runtime/executions/${id}/subagents.jsonl`, `${records.map((r) => JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', ...r, result: JSON.stringify(r.result) })).join('\n')}\n`);
  return { ...ctx, log };
};

test('a revision changing only BIZ-02 needs a review of BIZ-02 only; BIZ-01 reuses an earlier fingerprinted review', async (t) => {
  const { log, gate } = await chainSetup(t);
  const before = two();
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(before) });
  const after = two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다');
  const fp = requirementsFingerprints(after);
  assert.equal(fp.biz['BIZ-01'], requirementsFingerprints(before).biz['BIZ-01']);
  assert.notEqual(fp.biz['BIZ-02'], requirementsFingerprints(before).biz['BIZ-02']);
  await log('rf-1', { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: fp });
  assert.equal((await gate(after)).ok, true, messages(await gate(after)));
  // (b) BIZ-01 changed too: its rows are missing from the new review and the old fingerprint no longer matches
  const both = two('정산은 확정된 거래만 센다 (수정)', '정산은 취소된 거래도 센다');
  await log('rf-1', { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(both) });
  const verdict = await gate(both);
  assert.equal(verdict.ok, false);
  assert.match(messages(verdict), /BIZ-01/);
});

test('an earlier review without fingerprints supplies nothing: a full review is required', async (t) => {
  const { log, gate } = await chainSetup(t);
  const after = two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다');
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS } });
  await log('rf-1', { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(after) });
  const verdict = await gate(after);
  assert.equal(verdict.ok, false);
  assert.match(messages(verdict), /BIZ-01/);
});

test('a verify run counts only for the same answers fingerprint', async (t) => {
  const { stops, answer, gate } = await setup(t);
  await answer();
  const verify = { unsupported: [], conflicts: [] };
  await stops({ result: main }, { result: verify, fp: answersFingerprint(new Map([['rf-1:1', '다른 답']])) });
  assert.equal((await gate(doc())).ok, false);
  await stops({ result: main }, { result: verify, fp: AFP });
  assert.equal((await gate(doc())).ok, true);
});

test('gap-rows with an execution id writes only the changed BIZ rows', async (t) => {
  const { root, log, write } = await chainSetup(t);
  const before = two();
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(before) });
  const after = two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다');
  await write('draft.md', after);
  const run = (...extra) => spawnSync(process.execPath, [join(process.cwd(), '.harness/scripts/harness-requirements.mjs'), 'gap-rows', '--draft', join(root, 'draft.md'), '--out', join(root, 'rows.json'), ...extra], { encoding: 'utf8' });
  const scoped = run('--execution-id', 'rf-1', '--root', root);
  assert.equal(scoped.status, 0, scoped.stderr);
  const written = JSON.parse(await readFile(join(root, 'rows.json'), 'utf8'));
  assert.equal(written.scope, 'changed');
  assert.deepEqual(written.changed_biz, ['BIZ-02']);
  assert.ok(written.rows.length > 0 && written.rows.every((row) => row.biz === 'BIZ-02'));
  assert.equal(run().status, 0);
  const all = JSON.parse(await readFile(join(root, 'rows.json'), 'utf8'));
  assert.equal(all.scope, 'all');
  assert.ok(all.rows.some((row) => row.biz === 'BIZ-01'));
});

// gap-review-accepted.json: the final document's fingerprints and per-BIZ review items, written when the gate passes.
const OPEN_ROWS = (biz) => ROWS.map((row) => ({ ...row, biz, answered: row.axis === OPEN ? false : true, impact: 'high' }));
const acceptedFor = (text) => ({ fingerprints: requirementsFingerprints(text), biz: { 'BIZ-01': { rows: OPEN_ROWS('BIZ-01'), gaps: [], missing_inputs: [], defaults: DEFAULTS }, 'BIZ-02': { rows: OPEN_ROWS('BIZ-02'), gaps: [], missing_inputs: [], defaults: DEFAULTS } } });

test('a BIZ unchanged since the accepted record is reused without per-row checks, whatever the stop-time fingerprint', async (t) => {
  const { root, log, gate, write } = await chainSetup(t);
  const before = two();
  // the reviewer's stop-time fingerprint differs from the accepted document (the worker edited it afterwards)
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(two('정산은 다르다')) });
  await write('.io/runtime/executions/old-1/gap-review-accepted.json', JSON.stringify(acceptedFor(before)));
  const after = two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다');
  await log('rf-1', { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(after) });
  // BIZ-01's 6.5 row is 확정 citing a question of an older chain that has no answer now: the checks are skipped for it
  const verdict = await gate(after);
  assert.equal(verdict.ok, true, messages(verdict));
  const record = JSON.parse(await readFile(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json'), 'utf8'));
  assert.deepEqual(record.fingerprints, requirementsFingerprints(settleUserSources(after)), 'of the document as it is finished');
  assert.deepEqual(Object.keys(record.biz).sort(), ['BIZ-01', 'BIZ-02']);
  assert.equal(record.biz['BIZ-01'].rows.length, ROWS.length);
  assert.equal(record.biz['BIZ-02'].rows.length, ROWS2.length);
  // BIZ-01 changed: it is no longer reused
  const both = two('정산은 확정된 거래만 센다 (수정)', '정산은 취소된 거래도 센다');
  await log('rf-1', { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(both) });
  assert.equal((await gate(both)).ok, false);
});

test('with nothing changed since the accepted record the chain owes no new review', async (t) => {
  const { log, gate, write } = await chainSetup(t);
  const before = two();
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS } });
  await write('.io/runtime/executions/old-1/gap-review-accepted.json', JSON.stringify(acceptedFor(before)));
  assert.equal((await gate(before)).ok, true);
  const verdict = await gate(two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다'));
  assert.equal(verdict.ok, false, 'a changed BIZ still needs a review');
  assert.match(messages(verdict), /older than the latest reopen/);
});

test('a gate pass writes gap-review-accepted.json; changedBizIds leaves out BIZ matching it', async (t) => {
  const { root, stops, gate } = await setup(t);
  await stops({ result: main });
  assert.equal((await gate(doc())).ok, true);
  const record = JSON.parse(await readFile(join(root, '.io/runtime/executions/rf-1/gap-review-accepted.json'), 'utf8'));
  const finished = settleUserSources(doc());
  assert.deepEqual(record.fingerprints, requirementsFingerprints(finished));
  assert.equal(record.biz['BIZ-01'].rows.length, ROWS.length);
  assert.deepEqual(await changedBizIds({ root, executionId: 'rf-1', requirements: finished }), []);
  assert.deepEqual(await changedBizIds({ root, executionId: 'rf-1', requirements: finished.replace('거래가 없으면', '거래가 0건이면') }), ['BIZ-01']);
});

const rowsCli = (root, draft, ...extra) => spawnSync(process.execPath, [join(process.cwd(), '.harness/scripts/harness-requirements.mjs'), 'gap-rows', '--draft', join(root, draft), '--out', join(root, 'rows.json'), ...extra], { encoding: 'utf8' });
const rowsFile = async (root) => JSON.parse(await readFile(join(root, 'rows.json'), 'utf8'));

test('an unanswered review keeps only its BIZ in scope, and the answered rerun passes finish', async (t) => {
  const { root, log, gate, write } = await chainSetup(t);
  const before = two();
  await log('old-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS } });
  await write('.io/runtime/executions/old-1/gap-review-accepted.json', JSON.stringify(acceptedFor(before)));
  const after = two('정산은 확정된 거래만 센다', '정산은 취소된 거래도 센다');
  await write('draft.md', after);
  assert.equal(rowsCli(root, 'draft.md', '--execution-id', 'none-1', '--root', root).status, 0);
  const unanswered = { result: { rows: ROWS2.map((row) => ({ ...row, answered: false, impact: 'high' })), gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(after) };
  await log('rf-1', unanswered);
  assert.deepEqual(await changedBizIds({ root, executionId: 'rf-1', requirements: after }), ['BIZ-02']);
  const run = rowsCli(root, 'draft.md', '--execution-id', 'rf-1', '--root', root);
  assert.equal(run.status, 0, run.stderr);
  const scoped = await rowsFile(root);
  assert.deepEqual([scoped.scope, scoped.changed_biz], ['changed', ['BIZ-02']]);
  assert.equal(scoped.rows.length, ROWS2.length);
  assert.equal((await gate(after)).ok, false);
  await log('rf-1', unanswered, { result: { rows: ROWS2, gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(after) });
  const verdict = await gate(after);
  assert.equal(verdict.ok, true, messages(verdict));
});

test('nothing left to review writes empty rows and needs no reviewer; a first run lists all; paths are in the rows file', async (t) => {
  const { root, log, write } = await chainSetup(t);
  await write('requirements.md', two());
  const first = JSON.parse(rowsCli(root, 'requirements.md', '--execution-id', 'rf-1', '--root', root).stdout);
  assert.deepEqual([first.scope, first.reviewer_needed], ['all', true]);
  assert.equal((await rowsFile(root)).requirements_draft_path, join(root, 'requirements.md'));
  assert.equal('requirements_review_path' in await rowsFile(root), false);

  await log('rf-1', { result: { rows: [...ROWS, ...ROWS2], gaps: [], missing_inputs: [], defaults: DEFAULTS }, fingerprints: requirementsFingerprints(two()) });
  const again = JSON.parse(rowsCli(root, 'requirements.md', '--execution-id', 'rf-1', '--root', root).stdout);
  assert.deepEqual([again.scope, again.count, again.reviewer_needed], ['changed', 0, false]);
  const written = await rowsFile(root);
  assert.deepEqual([written.scope, written.changed_biz, written.rows], ['changed', [], []]);

  await write('requirements-review.md', '');
  rowsCli(root, 'requirements.md');
  assert.equal((await rowsFile(root)).requirements_review_path, join(root, 'requirements-review.md'));
});
