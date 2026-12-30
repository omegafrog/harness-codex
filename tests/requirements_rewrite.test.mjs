import assert from 'node:assert/strict';
import test from 'node:test';
import { copiedRules, formProblems, longLines, misshapen, leftOut, oneToOne, formerDecisions, formerRequest, isFormerLayout, overlaps, rewriteReport, wordy } from '../.harness/src/workflow/requirements-rewrite.mjs';
import { layoutProblems, withoutRuleLinks, withRuleLinks } from '../.harness/src/workflow/requirements-layout.mjs';
import { checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { requirementsSkeleton } from '../.harness/src/workflow/strategic-map.mjs';

const FORMER = `# 요구사항 명세

## 2. 업무

### BIZ-01 정산 마감 (SD-01)

- 예외 시나리오:
  - EX-01 [SC-01] 원장을 읽지 못하면 마감하지 않고 담당자에게 3회까지 다시 알린다
  - EX-02 [SC-01] 원장 읽기가 중단되면 마감하지 않는다
- 완료 조건:
  - AC-01 [SC-01, INV-01] 취소된 거래를 뺀 합계가 보인다
  - AC-02 [SC-01, INV-01] 취소된 거래 2건은 합계에 들어가지 않는다
- 업무 규칙:
  - INV-01 [SC-01] 취소된 거래는 합계에서 뺀다
  - INV-02 [SC-01] 취소된 거래는 합계에 넣지 않는다
`;
const NOW = `# 요구사항 명세

## 목표

| 목표 | 달성 기준 | 계산 방법 |
|---|---|---|
| 정산 오류 감소 | 오류율 1% 미만 | INV-01 |

## 업무 목록

## 2. 업무

### BIZ-01 정산 마감 (SD-01)

**목적**: 월 정산을 마감

#### 핵심 규칙

##### INV-01 취소 거래 제외
취소된 거래 → 합계에서 제외

#### 완료 조건

##### AC-01 합계 표시
취소 거래를 뺀 합계가 보임
- 확인 대상: INV-01

#### 예외

##### EX-01 원장 읽기 실패
- 상황: 원장 읽기 실패 또는 중단
- 처리: 마감 안 함, 담당자에게 다시 알림

## 6. 공통

### 6.4 E2E 시나리오

- 업무: BIZ-01
1. 마감 → 합계 확인 (AC-01)

## 요청 원문

> INV-01은 그대로
`;

test('a new document accounts for every decision of the user, and names figures that did not arrive', () => {
  assert.ok(isFormerLayout(FORMER));
  assert.ok(!isFormerLayout(NOW));
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW }).lost.map(({ id }) => id).sort(), ['EX-02', 'INV-02'], 'completion conditions are written anew');
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW, decided: (id) => id !== 'EX-02' }).lost.map(({ id }) => id), ['INV-02'], 'what an agent settled may stay behind');
  const map = { 'INV-02': ['INV-01'], 'EX-02': 'EX-01' };
  const done = rewriteReport({ before: FORMER, after: NOW, map });
  assert.deepEqual(done.lost, []);
  assert.deepEqual(done.figures, [{ id: 'EX-01', missing: ['3'], now: ['EX-01'] }]);
  assert.deepEqual(done.rows.find(({ id }) => id === 'INV-02'), { id: 'INV-02', before: '취소된 거래는 합계에 넣지 않는다', now: ['INV-01'] });
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW, map: { ...map, 'INV-02': ['INV-77'] } }).lost.map(({ id }) => id), ['INV-02'], 'a target that does not exist');
});

test('the worker gets the decisions and the request of the former document, not the document', () => {
  const text = FORMER.replace('## 2. 업무', '- 요청 원문:\n\n  > 정산을 고쳐줘\n  > 둘째 줄\n\n- 참여한 stakeholder: REQUESTER\n\n## 2. 업무') + '\n## 6. 공통\n\n### 6.1 범위·비목표\n\n| NG-01 | 제외 | 환율 |\n\n### 6.4 E2E 시나리오\n\nE2E-01\n';
  assert.equal(formerRequest(text), '정산을 고쳐줘\n둘째 줄');
  const list = formerDecisions(text, (id) => id !== 'INV-02');
  assert.match(list, /## BIZ-01 정산 마감 \(SD-01\)\n\n- EX-01 원장을 읽지 못하면 마감하지 않고 담당자에게 3회까지 다시 알린다\n- EX-02 /);
  assert.match(list, /## 6\.1 범위·비목표\n\n\| NG-01 \| 제외 \| 환율 \|/);
  assert.match(list, /## 이전 문서에서 에이전트가 정한 규칙[^\n]*\n\n- INV-02 취소된 거래는 합계에 넣지 않는다\n$/);
  assert.doesNotMatch(list, /AC-0|E2E|BIZ-01[^\n]*\n\n\n/);
});

test('entries that look alike are hinted at', () => {
  const twice = NOW.replace('##### INV-01 취소 거래 제외\n취소된 거래 → 합계에서 제외', '##### INV-01 보류 집계\n적절하게 보류한 질문은 정답률에서 제외하고 따로 집계\n\n##### INV-02 보류율\n적절하게 보류한 질문은 정답률에서 제외하고 별도로 집계');
  assert.deepEqual(overlaps(twice), [['INV-01', 'INV-02']]);
  assert.deepEqual(overlaps(NOW), []);
  assert.deepEqual(wordy(NOW), []);
  assert.deepEqual(wordy(NOW.replace('취소된 거래 → 합계에서 제외', '취소된 거래는 합계에서 뺀다. 환불도 같다.')), ['INV-01']);
});

test('goals, the list of activities and the common sections lead to the rules by name', () => {
  const linked = withRuleLinks(NOW);
  assert.match(linked, /\| 정산 오류 감소 \| 오류율 1% 미만 \| \[INV-01 취소 거래 제외\]\(#inv-01-취소-거래-제외\) \|/);
  assert.match(linked, /## 업무 목록\n\n- \[BIZ-01 정산 마감\]\(#biz-01-정산-마감-sd-01\)\n\n## 2\. 업무/);
  assert.match(linked, /합계 확인 \(\[AC-01 합계 표시\]/);
  assert.match(linked, /> INV-01은 그대로/);
  assert.equal(withRuleLinks(linked), linked);
  assert.equal(withoutRuleLinks(linked), NOW);
  assert.deepEqual(layoutProblems(linked), []);
});

test('a new document starts with the goals and ends with the request', () => {
  const text = requirementsSkeleton('set', '정산을 고쳐줘\n둘째 줄');
  assert.ok(['## 목표', '## 업무 목록', '## 2. 업무', '## 요청 원문', '> 정산을 고쳐줘\n> 둘째 줄'].map((part) => text.indexOf(part)).every((at, index, all) => at > (all[index - 1] ?? 0)));
});

test('a confirmed goal stands on top with its figure, and its rule names it as the source', () => {
  const analysis = '## 사용자 의도\n\n| INT | 구분 | 내용 | 근거 |\n|---|---|---|---|\n| INT-01 | 목표 | 정산 오류를 줄인다. (확인: 오류율 1%) | 사용자 답변 |\n| INT-02 | 꼭 지킬 것 | 취소 거래 제외 | 사용자 답변 |\n';
  const goals = (text) => checkRequirementsDocument({ requirements: text, stage: 'requirements', complete: true, analysis }).errors.filter(({ code }) => code === 'GOAL_NOT_REFLECTED').map(({ id }) => id);
  const cited = `${NOW}\n## 7. 출처 기록\n\n| ID | 출처 | 참조 |\n|---|---|---|\n| INV-01 | 사용자 결정 | INT-01 |\n`;
  assert.deepEqual(goals(cited), []);
  assert.deepEqual(goals(NOW), ['INT-01']);
  assert.deepEqual(goals(cited.replace('오류율 1% 미만', '오류율을 낮춤')), ['INT-01']);
});

test('a document converted from the former sentences is refused, one written anew is not', () => {
  const long = (n) => `정산 담당자가 ${n}번 원장을 읽는 동안 취소 요청이 들어오면 그 거래는 이번 달 합계에서 빼고 다음 달 합계에도 넣지 않으며 담당자에게 뺀 이유를 화면에 알린다`;
  const former = `## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n\n- 업무 규칙:\n${[1, 2, 3].map((n) => `  - INV-0${n} [SC-01] ${long(n)}`).join('\n')}\n  - INV-04 [SC-01] 마감은 월 1회만 한다\n`;
  const now = (...bodies) => `## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n\n#### 핵심 규칙\n\n${bodies.map((body, i) => `##### INV-0${i + 1} 이름\n${body}\n`).join('\n')}`;
  assert.deepEqual(copiedRules(former, now(long(1), long(2), long(3), '마감은 월 1회만 한다')), ['INV-01', 'INV-02', 'INV-03']);
  assert.deepEqual(copiedRules(former, now(long(1), '원장 읽는 중 취소 → 합계 제외', '뺀 이유를 화면에 표시', '마감은 월 1회만 한다')), [], 'one kept sentence is no conversion');
  assert.deepEqual(copiedRules(former, ''), []);
});

test('a heading cut in two and a line of ids alone are refused', () => {
  const broken = NOW.replace('## 6. 공통', '## 6.\n공통').replace('취소된 거래 → 합계에서 제외', '취소된 거래 → 합계에서 제외\nOPEN-01');
  assert.deepEqual(layoutProblems(NOW), []);
  assert.equal(layoutProblems(broken).filter(({ why }) => /heading without a title|holds only an id/.test(why)).length, 2);
});

test('completion conditions that mirror the rules are pointed out, a few scenes are not', () => {
  const doc = (acs) => `## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n\n#### 핵심 규칙\n\n${Array.from({ length: 10 }, (_, i) => `##### INV-${i + 10} 이름\n규칙 ${i}\n`).join('\n')}\n#### 완료 조건\n\n${acs}`;
  const mirror = Array.from({ length: 10 }, (_, i) => `##### AC-${i + 10} 이름\n확인 ${i}\n- 확인 대상: INV-${i + 10}\n`).join('\n');
  assert.deepEqual(oneToOne(doc(mirror)), { conditions: 10, entries: 10, single: 10 });
  assert.equal(oneToOne(doc('##### AC-10 이름\n확인\n- 확인 대상: INV-10, INV-11\n')), null);
});

test('a rule an agent settled that is gone is named, one that moved is not', () => {
  assert.deepEqual(leftOut(FORMER, NOW, {}, (id) => id !== 'INV-02'), ['INV-02']);
  assert.deepEqual(leftOut(FORMER, NOW, { 'INV-02': ['INV-01'] }, (id) => id !== 'INV-02'), []);
});

test('the form check names full sentences, running flow and actors without their work, and passes the template form', () => {
  const good = NOW.replace('#### 핵심 규칙', '#### 주체\n\n- 담당자: 정산 마감\n\n#### 흐름\n\n1. 담당자가 마감 요청\n2. 합계 확정\n\n#### 핵심 규칙');
  assert.deepEqual(formProblems(good), []);
  assert.equal(misshapen(good), false);
  const bad = good.replace('- 담당자: 정산 마감', '- 담당자와 관리자').replace('1. 담당자가 마감 요청\n2. 합계 확정', '담당자가 마감을 요청한다. 합계가 확정된다.').replace('취소된 거래 → 합계에서 제외', '취소된 거래는 합계에서 제외한다.');
  assert.deepEqual([...new Set(formProblems(bad).map(({ id }) => id))].sort(), ['BIZ-01 주체', 'BIZ-01 흐름', 'INV-01']);
  assert.deepEqual(formProblems(bad, { biz: 'BIZ-02' }), []);
  const bold = good.replace('#### 주체', '**주체**').replace(/(#### 핵심 규칙[^\n]*\n)/, '$1\n**합계**\n');
  assert.deepEqual(formProblems(bold).map(({ id }) => id), ['BIZ-01 주체', 'BIZ-01 합계'], 'a bold line is no heading');
});

test('a line over the limit is named by its entry and activity, without making the document one to write again', () => {
  const long = NOW.replace('취소된 거래 → 합계에서 제외', '마감 기록을 남기지 못함 → 마감하지 않고 사유 표시, 담당자에게 알림, 자동 재시도 없음');
  assert.notEqual(long, NOW);
  assert.deepEqual(longLines(NOW), []);
  assert.deepEqual(longLines(long).map(({ id }) => id), ['INV-01']);
  assert.deepEqual(longLines(long, { biz: 'BIZ-02' }), []);
  assert.equal(misshapen(long), false);
});
