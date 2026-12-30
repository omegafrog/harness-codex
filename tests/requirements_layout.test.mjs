import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { asFieldLines, fieldForm, isReaderLayout, layoutProblems, withoutRuleLinks, withRuleLinks } from '../.harness/src/workflow/requirements-layout.mjs';
import { bizBlocks, checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { bizItems, renderRequirementsMarkdown, validate } from '../.harness/src/workflow/requirements-json.mjs';
import { requirementIdDigests, requirementItems } from '../.harness/src/workflow/requirements-id-diff.mjs';
import { designRules } from '../.harness/src/workflow/design-rule-check.mjs';
import { dataSectionInput } from '../.harness/src/workflow/section-input.mjs';
import { requirementsFingerprint } from '../.harness/src/workflow/requirements-approval-carry.mjs';
import { outsideFences } from '../.harness/src/workflow/structure-model.mjs';
import { writeBizView } from '../.harness/src/workflow/biz-view.mjs';

const template = await readFile(new URL('../.harness/internal-skills/requirements-fix/references/template.md', import.meta.url), 'utf8');
const SAMPLE = template.slice(template.indexOf('# 요구사항 명세'), template.indexOf('## 6. 공통'));

async function workspace(t, text) {
  const root = await mkdtemp(join(tmpdir(), 'requirements-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), text);
  return { root, read: (name) => readFile(join(root, 'docs/specs/set', name), 'utf8') };
}

test('the template is written in the reader layout: purpose first, then rules, completion conditions and exceptions', () => {
  assert.ok(isReaderLayout(SAMPLE));
  assert.deepEqual(layoutProblems(SAMPLE), []);
  const biz = SAMPLE.slice(SAMPLE.indexOf('### BIZ-01'));
  const order = ['**목적**', '#### 주체', '#### 흐름', '#### 핵심 규칙', '#### 완료 조건', '#### 예외'].map((part) => biz.indexOf(part));
  assert.ok(order.every((at, index) => at > (order[index - 1] ?? -1)), order.join());
  assert.doesNotMatch(biz, /통과|상태:|컨텍스트|stakeholder|\[SC-|<a /);
});

test('every check and later stage reads the whole text of each rule', () => {
  const [block] = bizBlocks(outsideFences(SAMPLE));
  const ids = ['INV-01', 'INV-02', 'AC-01', 'AC-02', 'AC-03', 'EX-01', 'EX-90'];
  assert.deepEqual(ids.filter((id) => !block.defined.has(id)), []);
  assert.match(block.definitions.get('EX-01'), /EX-01 로그인 안 함: 상황: 로그인하지 않은 사용자가 글을 올림; 처리: 작성 거절, 로그인 안내/);
  assert.match(block.definitions.get('EX-90'), /자료 읽기 실패: 상황: .*; 처리: /);
  assert.equal(block.fields.get('업무 주체').trim(), '회원: 작성; 운영자: 조회');
  assert.deepEqual(checkRequirementsDocument({ requirements: SAMPLE, stage: 'requirements', complete: false }).errors, []);
  assert.match(requirementItems(SAMPLE)['INV-01'].requirement ?? JSON.stringify(requirementItems(SAMPLE)['INV-01']), /최대 5,000자/);
  assert.match(dataSectionInput({ requirements: SAMPLE, design: '' }), /- INV-01 본문 길이: 최대 5,000자/);
  assert.match(designRules({ requirements: SAMPLE, design: '| 규칙 | 담당 |\n|---|---|\n| INV-01 | Post |\n' })[0].requirement, /최대 5,000자/);
});

test('a change in the text below a rule heading changes that rule, and links or a regrouping change none', () => {
  const before = requirementIdDigests(SAMPLE);
  const changed = (text) => Object.entries(requirementIdDigests(text)).filter(([id, digest]) => before[id] !== digest).map(([id]) => id);
  assert.deepEqual(changed(SAMPLE.replace('최대 5,000자', '최대 6,000자')), ['INV-01']);
  assert.deepEqual(changed(SAMPLE.replace('처리: 작성 거절', '처리: 임시 저장')), ['EX-01']);
  assert.deepEqual(changed(withRuleLinks(SAMPLE)), []);
  assert.deepEqual(changed(SAMPLE.replace('**입력**', '**본문과 목록**')), []);
  assert.deepEqual(requirementsFingerprint(withRuleLinks(SAMPLE)), requirementsFingerprint(SAMPLE), 'an approval does not depend on the links');
});

test('a citation shows the name of its rule and leads to its heading', () => {
  const linked = withRuleLinks(SAMPLE);
  assert.match(linked, /- 확인 대상: \[INV-02 목록 순서\]\(#inv-02-목록-순서\)/);
  assert.match(linked, /- 공통 규칙: \[EX-90 자료 읽기 실패\]\(#ex-90-자료-읽기-실패\)/);
  assert.equal(withRuleLinks(linked), linked);
  assert.equal(withoutRuleLinks(linked), SAMPLE);
  const slugs = [...linked.matchAll(/^#+ (.+)$/gm)].map((match) => match[1].toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/ /g, '-'));
  for (const [, target] of linked.matchAll(/\]\(#([^)]+)\)/g)) assert.ok(slugs.includes(target), target);
  assert.match(withRuleLinks(linked.replace('##### INV-02 목록 순서', '##### INV-02 새 글 위치')), /\[INV-02 새 글 위치\]\(#inv-02-새-글-위치\)/, 'a renamed rule renames its citations');
  assert.match(withRuleLinks(SAMPLE.replace('- 확인 대상: INV-02', '- 확인 대상: INV-02 목록 순서, `INV-02`, INV-77')), /- 확인 대상: \[INV-02 목록 순서\]\(#inv-02-목록-순서\), `INV-02`, INV-77\n/);
});

test('a table under a rule keeps what each cell means, and every rule keeps its line number', () => {
  const text = SAMPLE.replace('최대 5,000자', '등급별 최대 길이\n\n| 등급 | 길이 |\n|---|---|\n| 일반 | 5,000자 |\n| 우수 | 9,000자 |');
  assert.match(fieldForm(text), /- INV-01 본문 길이: 등급별 최대 길이; 등급: 일반, 길이: 5,000자; 등급: 우수, 길이: 9,000자/);
  const lines = text.split('\n'), read = asFieldLines(lines);
  assert.equal(read.length, lines.length);
  for (const id of ['INV-02', 'AC-03', 'EX-01']) assert.equal(read.findIndex((line) => line.trim().startsWith(`- ${id} `)), lines.findIndex((line) => line.startsWith(`##### ${id} `)));
});

test('what a reader or a later stage could not use is named', () => {
  const problems = (text) => layoutProblems(text).map(({ id }) => id);
  assert.deepEqual(problems(SAMPLE.replace('##### INV-01 본문 길이', '##### INV-01')), ['INV-01']);
  assert.deepEqual(problems(SAMPLE.replace('최대 5,000자\n', '')), ['INV-01']);
  assert.deepEqual(problems(SAMPLE.replace('##### INV-02 목록 순서\n새', '- INV-02 새')), ['INV-02']);
  assert.deepEqual(problems('## 2. 업무\n\n### BIZ-01 글 쓰기\n\n- 업무 목적: 글을 쓴다\n- 업무 규칙:\n  - INV-01 최대 5,000자다\n'), ['INV-01', 'BIZ-01']);
});

test('requirements.json is derived from the document and keeps only passes of its own', async (t) => {
  const { root, read } = await workspace(t, SAMPLE);
  const first = renderRequirementsMarkdown(root, 'set');
  assert.deepEqual(first.errors, []);
  const json = JSON.parse(await read('requirements.json'));
  assert.deepEqual(validate(json), []);
  assert.deepEqual(json.items.map(({ id, context, actor, exceptions, done_when, passes }) => [id, context, actor, exceptions.length, done_when.length, passes]), [['BIZ-01', 'SD-01', '회원: 작성; 운영자: 조회', 1, 3, false]]);
  assert.match(await read('requirements.md'), /\[INV-02 목록 순서\]\(#inv-02-목록-순서\)/);
  json.items[0].passes = true; json.items[0].actor = '손으로 고침';
  await writeFile(join(root, 'docs/specs/set/requirements.json'), JSON.stringify(json));
  assert.equal(renderRequirementsMarkdown(root, 'set').changed, false);
  assert.deepEqual(bizItems(root, 'set').map(({ actor, passes }) => [actor, passes]), [['회원: 작성; 운영자: 조회', true]]);
});

test('the page of one business shows the layout, and a link out of it leads to requirements.md', async (t) => {
  const { root, read } = await workspace(t, SAMPLE);
  renderRequirementsMarkdown(root, 'set');
  writeBizView(root, 'set');
  const page = await read('biz/BIZ-01.md');
  assert.match(page, /##### INV-01 본문 길이\n최대 5,000자/);
  assert.match(page, /\[INV-02 목록 순서\]\(#inv-02-목록-순서\)/);
  assert.match(page, /\[EX-90 자료 읽기 실패\]\(\.\.\/requirements\.md#ex-90-자료-읽기-실패\)/);
});

test('a document of an earlier Harness is read as before', () => {
  const former = '## 2. 업무\n\n### BIZ-01 글 쓰기 (SD-01)\n\n- 업무 규칙:\n  - INV-01 최대 5,000자다\n';
  assert.equal(isReaderLayout(former), false);
  assert.equal(fieldForm(former), former);
  assert.equal(withRuleLinks(former), former);
});

test('rules under one heading per topic and actors under a heading read as one field each', () => {
  const text = '## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n\n**목적**: 월말 합계 확정\n\n#### 주체\n\n- 담당자: 마감 요청\n- 관리자: 조회\n\n#### 핵심 규칙: 합계\n\n##### INV-01 취소 제외\n취소 거래 제외\n\n#### 핵심 규칙: 마감\n\n##### INV-02 마감 시점\n월말\n';
  const read = fieldForm(text);
  assert.match(read, /- 업무 목적: 월말 합계 확정/);
  assert.match(read, /- 업무 주체: 담당자: 마감 요청; 관리자: 조회/);
  assert.equal(read.match(/- 업무 규칙:/g).length, 1);
  assert.match(read, /- 업무 규칙:\n[\s\S]*- INV-01 취소 제외: 취소 거래 제외\n[\s\S]*- INV-02 마감 시점: 월말/);
  assert.doesNotMatch(read, /^#{4,}/m);
  assert.equal(read.split('\n').length, text.split('\n').length);
});
