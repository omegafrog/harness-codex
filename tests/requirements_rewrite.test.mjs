import assert from 'node:assert/strict';
import test from 'node:test';
import { isFormerLayout, overlaps, rewriteReport, wordy } from '../.harness/src/workflow/requirements-rewrite.mjs';
import { layoutProblems, withoutRuleLinks, withRuleLinks } from '../.harness/src/workflow/requirements-layout.mjs';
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

| 목표 | 달성 기준 | 재는 규칙 | 근거 |
|---|---|---|---|
| 정산 오류 감소 | 오류율 1% 미만 | INV-01 | INT-01 |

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

test('a rewrite accounts for every former rule, and names figures that did not arrive', () => {
  assert.ok(isFormerLayout(FORMER));
  assert.ok(!isFormerLayout(NOW));
  const open = rewriteReport({ before: FORMER, after: NOW });
  assert.deepEqual(open.lost.map(({ id }) => id).sort(), ['AC-02', 'EX-02', 'INV-02']);
  const map = { 'INV-02': ['INV-01'], 'AC-02': 'AC-01', 'EX-02': ['EX-01'] };
  const done = rewriteReport({ before: FORMER, after: NOW, map });
  assert.deepEqual(done.lost, []);
  assert.deepEqual(done.figures, [{ id: 'EX-01', missing: ['3'], now: ['EX-01'] }]);
  assert.deepEqual(done.rows.find(({ id }) => id === 'INV-02'), { id: 'INV-02', before: '취소된 거래는 합계에 넣지 않는다', now: ['INV-01'] });
  assert.ok(!done.rows.some(({ id }) => id.startsWith('AC-')));
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW, map: { ...map, 'INV-02': ['INV-77'] } }).lost.map(({ id }) => id), ['INV-02'], 'a target that does not exist');
});

test('a rule may be dropped with a reason only when the user did not decide it', () => {
  const map = { 'INV-02': { removed: '구현 방법이라 요구가 아님' }, 'AC-02': ['AC-01'], 'EX-02': ['EX-01'] };
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW, map }).lost, []);
  assert.deepEqual(rewriteReport({ before: FORMER, after: NOW, map, decided: (id) => id === 'INV-02' }).lost.map(({ id }) => id), ['INV-02']);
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
  assert.match(linked, /\| 정산 오류 감소 \| 오류율 1% 미만 \| \[INV-01 취소 거래 제외\]\(#inv-01-취소-거래-제외\) \| INT-01 \|/);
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
