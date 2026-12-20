import assert from 'node:assert/strict';
import test from 'node:test';

import { planSetStructureFindings, tacticalCopyFindings, requirementOwnershipFindings } from '../.harness/src/workflow/plan-set-structure.mjs';

const ticket = (id, dependency) => ({ id, body: `# ${id}\n\n## 의존한 결정\n\n- \`node\` 사용\n\n## 의존성\n\n${dependency}\n\n## 완료 기준\n\n- \`done\`\n` });
const row = (id, needs) => `| [${id}](${id}.md) | 요약 | ${needs} |`;
const index = (...rows) => ['# Plans', '', '| 계획 ID | 제목 | 의존성 |', '|---|---|---|', ...rows, '', '설명 문장.'].join('\n');
const plans = [ticket('a', '선행 ticket: 없음.'), ticket('b', '선행 ticket: `a`. `Foo` 타입을 쓴다.'), ticket('c', '- 선행 ticket:\n  - `a`\n  - `b` — 조회')];
const rows = [row('a', '없음'), row('b', 'a'), row('c', '`a`, [b](b.md)')];

test('a consistent plan set has no findings', () => {
  assert.deepEqual(planSetStructureFindings({ index: index(...rows), plans }), []);
  assert.deepEqual(planSetStructureFindings({ index: index(row('a', '-')), plans: [ticket('a', '없음')] }), []);
});

test('every mechanical defect is reported at once', () => {
  const findings = planSetStructureFindings({
    index: `${index(rows[0], row('b', 'a, a-ui'), row('ghost', '없음'), rows[0])}\n\n${rows[2]}\n`,
    plans: [plans[0], ticket('b', '선행 ticket: `a-cases`.'), plans[2]],
  }).join('\n');
  for (const expected of [
    /outside any table.*\[c\]\(c\.md\)/, /lists ticket a more than once/, /ghost\.md does not exist/, /c\.md is not listed/,
    /plans\.md: ticket b depends on a-ui, which is not/, /b\.md 의존성 names a-cases, which is not/, /dependencies of b disagree/,
  ]) assert.match(findings, expected);
});

test('cycles and a missing or unreadable declaration are rejected', () => {
  const cyclic = planSetStructureFindings({ index: index(row('a', 'b'), row('b', 'a')), plans: [ticket('a', '선행 ticket: `b`.'), ticket('b', '선행 ticket: `a`.')] });
  assert.deepEqual(cyclic, ['dependency cycle: a -> b -> a']);
  const broken = planSetStructureFindings({ index: index(row('a', '없음'), row('b', '없음')), plans: [{ id: 'a', body: '# a\n' }, ticket('b', '`a` 다음에 한다.')] }).join('\n');
  assert.match(broken, /a\.md has no `## 의존성` section/);
  assert.match(broken, /b\.md `## 의존성` needs exactly one/);
  assert.match(planSetStructureFindings({ index: '# Plans\n', plans: [plans[0]] }).join('\n'), /exactly one index table.*found 0/);
});

const design = [
  '| AS | 메서드 | 업무 | 호출 순서 | 사용 인터페이스 |', '|---|---|---|---|---|',
  '| AS-01 | S.run(input: In) → Out | BIZ-01 | 1. load &lt;a&gt; 2. 각 항목을 반복한다<br>3. [저장](x.md#a) `save` a \\| b | SearchPort |', '',
  '| 인터페이스 | 시그니처 | 소유 위치 |', '|---|---|---|',
  '| SearchPort | find(id: UUID, at: Long) → List&lt;Hit&gt; 또는 Failure(code; reason); save(hit: Hit) → void | core |',
].join('\n');
const copied = (procedure, methods) => ({ id: 't', body: [
  '| ID | 메서드 | 업무·모델 | 호출 순서 | 사용 인터페이스 |', '|---|---|---|---|---|',
  `| AS-01 | \`S.run(input: In) → Out\` | 다른 설명 | ${procedure} | **SearchPort** |`, '',
  '| 컨텍스트 | 인터페이스 | 시그니처 |', '|---|---|---|', `| c | SearchPort | ${methods} |`, '| c | OtherPort | x() → y |', '',
  '| AS-01 | 규칙 | 검증 테스트 |', '|---|---|---|', '| AS-01 | 다른 표 | t |',
].join('\n') });
const steps = '1. load <a>  2. 각 항목을 반복한다 3. 저장 save a \\| b';

test('copied tactical rows that differ only in formatting or list fewer methods pass', () => {
  assert.deepEqual(tacticalCopyFindings({ design, plans: [copied(steps, '`find(id: UUID,at: Long)` → List<Hit> 또는 Failure(code; reason)')] }), []);
});

test('rewritten application service rows and signatures are reported', () => {
  const findings = tacticalCopyFindings({ design, plans: [copied('1. load <a> 3. 저장 save a \\| b', 'find(id: UUID) → List<Hit> 또는 Failure(code; reason)<br>save(hit: Hit) → Hit; drop() → void')] });
  assert.equal(findings.length, 4);
  for (const [at, expected] of [/t\.md AS-01: column 호출순서 differs.*verbatim/, /SearchPort\.find: column 시그니처 parameters differs/, /SearchPort\.save: column 시그니처 result/, /SearchPort\.drop: .*no such method/].entries()) assert.match(findings[at], expected);
});

test('tacticalCopyFindings reads a signature led by non-ASCII qualifier words', () => {
  const qualified = design.replace(/find\(id: UUID, at: Long\)[^|]*save\(hit: Hit\) → void/, '기존 findByTurnId(turnId: UUID) → RuntimeTurn?; save(turn: RuntimeTurn) → void');
  const check = (methods) => tacticalCopyFindings({ design: qualified, plans: [copied(steps, methods)] });
  assert.deepEqual(check('findByTurnId(turnId: UUID) → RuntimeTurn?; save(turn: RuntimeTurn) → void'), []);
  assert.deepEqual(check('기존 findByTurnId(turnId: UUID) → RuntimeTurn?'), []);
  const findings = check('find(turnId: UUID) → RuntimeTurn?');
  assert.equal(findings.length, 1);
  assert.match(findings[0], /SearchPort\.find: .*no such method/);
});

const owning = (id, ...ids) => ({ id, body: `# ${id}\n\n## 소유 규칙과 검증\n\n| 요구 | 강제 위치 |\n|---|---|\n${ids.map((item) => `| ${item} 설명 | x |`).join('\n')}\n\n## 완료 기준\n\n- done\n` });
const requirementsText = '# Req\n\n- INV-1: a\n- INV-2: b\n- AC-1: c\n';

test('requirement ownership reports duplicate, unowned and unknown ids together', () => {
  const findings = requirementOwnershipFindings({ requirements: requirementsText, plans: [owning('a', 'INV-1', 'INV-9'), owning('b', 'INV-1')] });
  assert.equal(findings.length, 3);
  assert.match(findings[0], /INV-1 is owned by a, b; the GUIDE requires exactly one owner/);
  assert.match(findings[1], /owned by no ticket: INV-2, AC-1/);
  assert.match(findings[2], /not defined in requirements\.md: INV-9/);
});

test('requirement ownership passes with one owner each and skips plans without the section or empty requirements', () => {
  assert.deepEqual(requirementOwnershipFindings({ requirements: requirementsText, plans: [owning('a', 'INV-1', 'AC-1'), owning('b', 'INV-2')] }), []);
  assert.deepEqual(requirementOwnershipFindings({ requirements: requirementsText, plans: [ticket('a', '선행 ticket: 없음.')] }), []);
  assert.deepEqual(requirementOwnershipFindings({ requirements: '', plans: [owning('a', 'INV-1')] }), []);
});
