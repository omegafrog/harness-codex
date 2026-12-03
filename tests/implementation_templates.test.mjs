import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SKILLS = '.harness/internal-skills';
const REQUIRED = {
  'tactical-technology': ['## 체크리스트', '## 선택·비교', '## 실행·검증', '## 구성요소별 결정', '항목 | 판정 | 결정·근거'],
  'tactical-api': ['## 적용 범위', '## 공통 규약', '## Endpoint', '## 범위 밖', 'Method / path'],
  'tactical-data': ['## 저장 상태', '## 인프라 바인딩', '## 데이터 전달 계약', 'context-components-v1'],
};

for (const [name, needles] of Object.entries(REQUIRED)) {
  test(`${name} template exists, is linked from its GUIDE and has the gate sections`, () => {
    const template = readFileSync(`${SKILLS}/${name}/references/template.md`, 'utf8');
    const guide = readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8');
    assert.match(guide, /references\/template\.md/);
    for (const needle of needles) assert.ok(template.includes(needle), `${name}: ${needle}`);
  });
}

test('design-granularity reference exists, is linked from the reviewer and design GUIDEs, and has both sections', () => {
  const ref = readFileSync(`${SKILLS}/tactical-contract-review/references/design-granularity.md`, 'utf8');
  assert.match(ref, /^## MUST/m);
  assert.match(ref, /^## DEFERRED/m);
  for (const name of ['tactical-contract-review', 'tactical-data', 'tactical-api', 'tactical-technology', 'application-service', 'domain-model', 'context-boundary']) {
    assert.match(readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8'), /design-granularity\.md/, name);
  }
});
