import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bizBlocks, changedBizIds, checkRequirementsDocument, evaluateRequirementsDocumentGate, gapReviewDefaults, requirementsDefaults, requirementsFingerprints } from '../.harness/src/workflow/requirements-document-gate.mjs';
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
