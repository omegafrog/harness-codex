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

test('requirements-fix keeps unsaid derived behavior out of confirmed requirements and reviewers hand it back', () => {
  const read = (p) => readFileSync(`${SKILLS}/${p}`, 'utf8');
  assert.match(read('requirements-fix/references/template.md'), /### 6\.7 사용자가 말하지 않은 추가 동작[\s\S]*\| 권장 \|/);
  assert.match(read('requirements-fix/GUIDE.md'), /글자 그대로 읽으면[\s\S]*6\.7[\s\S]*CONTEXT-MAP\.md/);
  assert.match(read('requirements-gap-review/GUIDE.md'), /owner_stage: requirements-fix/);
  assert.match(read('tactical-contract-review/GUIDE.md'), /requirements-fix/);
  for (const d of ['tactical-data', 'tactical-api', 'application-service', 'domain-model', 'context-boundary']) assert.match(read(`${d}/GUIDE.md`), /owner_stage: requirements-fix/, d);
});

test('design-granularity binds every finding to a requirement id and a MUST item, and reviewers link it with convergence rules', () => {
  const ref = readFileSync(`${SKILLS}/tactical-contract-review/references/design-granularity.md`, 'utf8');
  assert.match(ref, /^## 발견 단위/m);
  for (const n of ['요구 id', 'MUST 목록', '발견이 아니다']) assert.ok(ref.includes(n), n);
  assert.match(readFileSync(`${SKILLS}/tactical-contract-review/GUIDE.md`, 'utf8'), /previous_findings.*다른지|발견-단위/s);
  assert.match(readFileSync(`${SKILLS}/context-boundary/GUIDE.md`, 'utf8'), /pending_gaps/);
  assert.match(readFileSync(`${SKILLS}/tactical-api/GUIDE.md`, 'utf8'), /요구 id/);
});
