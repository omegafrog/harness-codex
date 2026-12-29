import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SKILLS = '.harness/internal-skills';
const REQUIRED = {
  'tactical-technology': ['## 체크리스트', '## 사용 기술', '## 실행·검증', '항목 | 판정 | 결정·근거', '- 고른 이유:', '- 채우는 방법:', '- 근거:', '- 대안:\n  - [', '- 기대 이득:', '- 안 쓴 이유:'],
  'tactical-api': ['## 적용 범위', '## 공통 규약', '## Endpoint', '## 범위 밖', 'Method / path'],
  'tactical-data': ['## 저장 상태', '## 데이터 아키텍처', '- 대상:', '- 필요한 이유:', '- 방식:', '- 보장과 한계:', '- 근거:', '- 대안:', '## 보존·일관성 제약', 'context-components-v1'],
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

test('scoped-reading reference exists, is linked from the eight stage GUIDEs, and has both headings', () => {
  const ref = readFileSync(`${SKILLS}/domain-model/references/scoped-reading.md`, 'utf8');
  assert.match(ref, /^## full read/m);
  assert.match(ref, /^## scoped read/m);
  for (const name of ['domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-technology', 'tactical-api', 'tactical-data', 'requirements-fix', 'to-ticket']) {
    assert.match(readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8'), /scoped-reading\.md/, name);
  }
});

test('the existing-entry-point table is in the template and referenced by the application-service and reviewer GUIDEs', () => {
  const template = readFileSync(`${SKILLS}/domain-model/references/template.md`, 'utf8');
  assert.match(template, /^\| 요구사항 \| 기존 진입점 \| 이번 요구가 바꾸는 점 \| 담당 AS \|$/m);
  for (const name of ['application-service', 'tactical-contract-review']) {
    assert.match(readFileSync(`${SKILLS}/${name}/GUIDE.md`, 'utf8'), /기존 진입점/, name);
  }
});

test('requirements-fix keeps unsaid derived behavior out of confirmed requirements and reviewers hand it back', () => {
  const read = (p) => readFileSync(`${SKILLS}/${p}`, 'utf8');
  assert.match(read('requirements-fix/references/template.md'), /### 6\.7 사용자가 말하지 않은 추가 동작[\s\S]*\| 권장 \|/);
  assert.match(read('requirements-fix/GUIDE.md'), /글자 그대로 읽으면[\s\S]*6\.7[\s\S]*CONTEXT-MAP\.md/);
  assert.match(read('requirements-gap-review/GUIDE.md'), /owner_stage: requirements-fix/);
  assert.match(read('tactical-contract-review/GUIDE.md'), /`requirements`로 적고 두 문장을 그대로 인용/);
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

test('tactical templates do not ask for types, source paths or migration mechanics', async () => {
  const { readFile } = await import('node:fs/promises');
  const skills = new URL('../.harness/internal-skills/', import.meta.url);
  const model = await readFile(new URL('domain-model/references/template.md', skills), 'utf8');
  const data = await readFile(new URL('tactical-data/references/template.md', skills), 'utf8');
  const granularity = await readFile(new URL('tactical-contract-review/references/design-granularity.md', skills), 'utf8');
  for (const column of ['필드·구성 값', '메서드', '시그니처', '소유 위치', '사용 메서드', '실패 계약', '호출 순서', '트랜잭션 경계']) assert.ok(model.includes(column), column);
  assert.doesNotMatch(model, /필드: 타입|입력·결과 타입|String|UUID|Optional</);
  assert.match(model, /1\.5KB/);
  assert.match(data, /컬럼·타입.*구현에 넘긴다/);
  assert.match(granularity, /domain-model\/references\/template\.md/);
});

test('data.md asks what is stored, which data architecture keeps it right and why, and which rules a requirement fixes', () => {
  const template = readFileSync(`${SKILLS}/tactical-data/references/template.md`, 'utf8');
  const guide = readFileSync(`${SKILLS}/tactical-data/GUIDE.md`, 'utf8');
  for (const text of [template, guide]) {
    assert.match(text, /저장 인터페이스/);
    assert.doesNotMatch(text, /인프라 바인딩|기술·구현 선언|트랜잭션 공유|데이터 전달 계약|조립·migration|전달 포트/);
  }
  assert.match(guide, /트랜잭션 경계[^\n]*\| `tactical-design\.md` \|/);
  for (const pattern of ['격리 수준', '아웃박스', '사가', 'CQRS', '레플리케이션']) assert.ok(guide.includes(pattern), pattern);
  assert.match(guide, /해당 없는 패턴을 나열하지 않는다/);
  assert.match(guide, /제품과 라이브러리, 그 이유 \| `technology\.md`/);
});

test('technology.md asks for technologies with reasons and alternatives, never for logic per Application Service', () => {
  const template = readFileSync(`${SKILLS}/tactical-technology/references/template.md`, 'utf8');
  const guide = readFileSync(`${SKILLS}/tactical-technology/GUIDE.md`, 'utf8');
  assert.doesNotMatch(template, /구성요소별 결정|대상 \(AS-xx/);
  for (const text of [template, guide]) {
    assert.match(text, /호출 순서, 클래스·메서드, 처리 절차, 트랜잭션 경계, 실패 처리/);
    assert.match(text, /설계의 로직만 바뀌었으면 이 문서를 고치지 않는다/);
  }
  assert.match(guide, /후보 이름을 넣지 않고 할 일로 먼저 검색[\s\S]*정해 둔 개수에서 멈추지 않는다[\s\S]*대안을 지어내지 말고/);
  assert.doesNotMatch(template, /기존 기술로 충족/);
  for (const text of [template, guide]) assert.match(text, /"이미 쓴다"나 "교체해야 한다"만으로/);
});
