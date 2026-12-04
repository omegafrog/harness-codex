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

test('scoped-reading reference exists, is linked from the nine stage GUIDEs, and has both headings', () => {
  const ref = readFileSync(`${SKILLS}/domain-model/references/scoped-reading.md`, 'utf8');
  assert.match(ref, /^## full read/m);
  assert.match(ref, /^## scoped read/m);
  for (const name of ['domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'requirements-fix', 'to-ticket']) {
    assert.match(readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8'), /scoped-reading\.md/, name);
  }
});

test('the existing-entry-point table is in the template and referenced by the application-service, reviewer and data GUIDEs', () => {
  const template = readFileSync(`${SKILLS}/domain-model/references/template.md`, 'utf8');
  assert.match(template, /^\| 요구사항 \| 기존 진입점 \| 이번 요구가 바꾸는 점 \| 담당 AS \|$/m);
  for (const name of ['application-service', 'tactical-contract-review', 'tactical-data']) {
    assert.match(readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8'), /기존 진입점/, name);
  }
});
