import assert from 'node:assert/strict';
import test from 'node:test';

import { planSetStructureFindings } from '../.harness/src/workflow/plan-set-structure.mjs';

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
