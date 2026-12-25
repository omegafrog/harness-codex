import assert from 'node:assert/strict';
import test from 'node:test';

import { planSetStructureFindings, tacticalCopyFindings, requirementOwnershipFindings, repairIndexTable, repairDependencies, copyTacticalRows } from '../.harness/src/workflow/plan-set-structure.mjs';

const ticket = (id, dependency) => ({ id, body: `# ${id}\n\n## 의존한 결정\n\n- \`node\` 사용\n\n## 의존성\n\n${dependency}\n\n## 완료 기준\n\n- \`done\`\n` });
const row = (id, needs) => `| [${id}](${id}.md) | 요약 | ${needs} |`;
const index = (...rows) => ['# Plans', '', '| 계획 ID | 제목 | 의존성 |', '|---|---|---|', ...rows, '', '설명 문장.'].join('\n');
const plans = [ticket('a', '선행 ticket: 없음.'), ticket('b', '선행 ticket: `a`. `Foo` 타입을 쓴다.'), ticket('c', '- 선행 ticket:\n  - `a`\n  - `b` — 조회')];
const rows = [row('a', '없음'), row('b', 'a'), row('c', '`a`, [b](b.md)')];

test('a consistent plan set has no findings', () => {
  assert.deepEqual(planSetStructureFindings({ index: index(...rows), plans }), []);
  assert.deepEqual(planSetStructureFindings({ index: index(row('a', '-')), plans: [ticket('a', '없음')] }), []);
});

test('every content defect is reported at once and layout defects become notes', () => {
  const notes = [];
  const findings = planSetStructureFindings({ notes,
    index: `${index(rows[0], row('b', 'a, a-ui'), row('ghost', '없음'), rows[0])}\n\n${rows[2]}\n`,
    plans: [plans[0], ticket('b', '선행 ticket: `a-cases`.'), plans[2]],
  }).join('\n');
  for (const expected of [
    /lists ticket a more than once/, /ghost\.md does not exist/, /c\.md is not listed/,
    /plans\.md: ticket b depends on a-ui, which is not/, /b\.md 의존성 names a-cases, which is not/,
  ]) assert.match(findings, expected);
  assert.doesNotMatch(findings, /outside any table|disagree/);
  assert.match(notes.map((item) => item.why).join('\n'), /outside any table.*\[c\]\(c\.md\)/);
  assert.match(notes.map((item) => item.why).join('\n'), /dependencies of b disagree/);
});

test('Harness rejoins a split index table and writes both dependency declarations from tickets.json', () => {
  const split = repairIndexTable(index(rows[0], rows[1]).replace(rows[1], `\n${rows[1]}`));
  assert.equal(split.removed, 1);
  assert.deepEqual(planSetStructureFindings({ index: split.index, plans: plans.slice(0, 2) }), []);
  const fixed = repairDependencies({ index: index(row('a', '없음'), row('b', '없음')), plans: [ticket('a', '없음'), ticket('b', '`a` 다음에 한다.')], dependsOn: new Map([['a', []], ['b', ['a']]]) });
  assert.match(fixed.index, /\[b\]\(b\.md\) \| 요약 \| a \|/);
  assert.deepEqual(fixed.bodies.map((item) => item.id), ['b']);
  assert.deepEqual(planSetStructureFindings({ index: fixed.index, plans: [ticket('a', '없음'), { id: 'b', body: fixed.bodies[0].body }] }), []);
  const cyclic = repairDependencies({ index: index(row('a', 'b'), row('b', 'a')), plans: [ticket('a', '없음'), ticket('b', '없음')], dependsOn: new Map([['a', ['b']], ['b', ['a']]]) });
  assert.deepEqual(planSetStructureFindings({ index: cyclic.index, plans: [{ id: 'a', body: cyclic.bodies[0].body }, { id: 'b', body: cyclic.bodies[1].body }] }), ['dependency cycle: a -> b -> a']);
});

test('an index row names its ticket by any cell with a known id', () => {
  const odd = ['# P', '', '| 번호 | 계획 | 의존성 |', '|---|---|---|', '| 1 | a: 첫 계획 | 없음 |', '| ??? | x | 없음 |'].join('\n');
  const findings = planSetStructureFindings({ index: odd, plans: [ticket('a', '없음')] });
  assert.deepEqual(findings.filter((item) => /no ticket ID/.test(item)).length, 1);
  assert.doesNotMatch(findings.join('\n'), /not listed/);
});

test('cycles and a missing or unreadable declaration are rejected', () => {
  const cyclic = planSetStructureFindings({ index: index(row('a', 'b'), row('b', 'a')), plans: [ticket('a', '선행 ticket: `b`.'), ticket('b', '선행 ticket: `a`.')] });
  assert.deepEqual(cyclic, ['dependency cycle: a -> b -> a']);
  const notes = [];
  planSetStructureFindings({ notes, index: index(row('a', '없음'), row('b', '없음')), plans: [{ id: 'a', body: '# a\n' }, ticket('b', '`a` 다음에 한다.')] });
  const broken = notes.map((item) => item.why).join('\n');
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
  assert.match(findings[1], /^ids outside any BIZ section owned by no ticket: INV-2, AC-1; add each .* of exactly one ticket$/);
  assert.match(findings[2], /not defined in requirements\.md: INV-9/);
});

test('requirement ownership passes with one owner each and skips plans without the section or empty requirements', () => {
  assert.deepEqual(requirementOwnershipFindings({ requirements: requirementsText, plans: [owning('a', 'INV-1', 'AC-1'), owning('b', 'INV-2')] }), []);
  assert.deepEqual(requirementOwnershipFindings({ requirements: requirementsText, plans: [ticket('a', '선행 ticket: 없음.')] }), []);
  assert.deepEqual(requirementOwnershipFindings({ requirements: '', plans: [owning('a', 'INV-1')] }), []);
});

const bizRequirements = '# Req\n\n- EX-0: early\n\n### BIZ-03 검색\n\n- INV-85: a\n- AC-16: b\n\n### BIZ-04 응답\n\n- INV-90: c\n\n## 6. 공통\n\n- AC-99: d\n';
const bizTickets = { tickets: [{ id: 'rag-evidence', biz_ids: ['BIZ-03'] }, { id: 'rag-search', biz_ids: ['BIZ-03'] }, { id: 'other', biz_ids: ['BIZ-04'] }] };

test('requirement ownership groups unowned ids per BIZ with candidate tickets and an outside-BIZ group', () => {
  const findings = requirementOwnershipFindings({ requirements: bizRequirements, plans: [owning('rag-evidence', 'INV-90')], tickets: bizTickets });
  assert.equal(findings.length, 2);
  assert.match(findings[1], /^BIZ-03 ids owned by no ticket: INV-85, AC-16; add each to the `## 소유 규칙과 검증` table of exactly one of its tickets: rag-evidence, rag-search$/);
  assert.match(findings[0], /^ids outside any BIZ section owned by no ticket: EX-0, AC-99; .*of exactly one ticket$/);
});

test('requirement ownership without tickets falls back to exactly one ticket per BIZ group', () => {
  const findings = requirementOwnershipFindings({ requirements: bizRequirements, plans: [owning('a', 'AC-99', 'EX-0')] });
  assert.equal(findings.length, 2);
  assert.match(findings[0], /^BIZ-03 ids owned by no ticket: INV-85, AC-16; .* of exactly one ticket$/);
  assert.match(findings[1], /^BIZ-04 ids owned by no ticket: INV-90; /);
});

test('requirement ownership names the BIZ tickets among duplicate owners', () => {
  const findings = requirementOwnershipFindings({ requirements: bizRequirements, plans: [owning('other', 'INV-85'), owning('rag-search', 'INV-85')], tickets: bizTickets });
  assert.match(findings[0], /INV-85 is owned by other, rag-search;.*BIZ-03 tickets among them: rag-search, so keep it in one of those/);
});

test('Harness copies a differing interface signature from the design, and notes a design with two rows', () => {
  const plan = copied(steps, 'find(id: UUID) → List<Hit> 또는 Failure(code; reason)<br>save(hit: Hit) → Hit; drop() → void');
  const fixed = copyTacticalRows({ design, body: plan.body });
  assert.ok(fixed.copied.some((item) => item.id === 'SearchPort' && item.columns.includes('시그니처')));
  assert.deepEqual(tacticalCopyFindings({ design, plans: [{ id: 't', body: fixed.body }] }).filter((item) => /SearchPort/.test(item)), []);
  const twice = `${design}\n| SearchPort | other(x: Int) → void | core |`;
  assert.equal(copyTacticalRows({ design: twice, body: plan.body }).copied.filter((item) => item.columns.includes('시그니처')).length, 0);
});
