import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { designRowsForTicket, hasDesignReferences, parseDesignRefs, referenceFindings, resolveDesignRefs } from '../.harness/src/workflow/design-refs.mjs';
import { copyTacticalRows, tacticalCopyFindings } from '../.harness/src/workflow/plan-set-structure.mjs';

const design = `## BC 커뮤니티

### 규칙 책임

| 소유 모델 | 규칙 | 근거 | 담당 메서드 |
|---|---|---|---|
| 본문 | 1000자 이하 | INV-01 | \`본문.create()\` |

### Application Service

| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |
|---|---|---|---|---|---|
| AS-01 | writePost() | BIZ-01 | 1 | tx | PostRepository |

### 사용 인터페이스

| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 |
|---|---|---|---|---|
| PostRepository | save(post: Post): PostId | domain | writePost | PostWriteFailed |

### 컨텍스트 경계

| 상대 컨텍스트 | 방향 | 허용 의존 |
|---|---|---|
| 인증 | 하류 | 방문자 확인 API |
`;
const data = `## 인프라 바인딩

### BC 커뮤니티

| 컨텍스트 | 인터페이스 | 구현체 |
|---|---|---|
| 커뮤니티 | PostRepository | JpaPostRepository |
`;
const ticket = (refs) => `# t\n\n## 대상\n\nx\n\n## 설계 참조\n\n${refs}\n\n## 범위\n\ny\n`;

test('parse: no section is null, bullets are deduplicated and notes dropped', () => {
  assert.equal(parseDesignRefs('# t\n'), null);
  assert.equal(hasDesignReferences(ticket('- AS-01')), true);
  assert.deepEqual(parseDesignRefs(ticket('- `AS-01` — 이유\n- AS-01\n- 규칙 INV-01')), ['AS-01', '규칙 INV-01']);
});

test('resolve: each reference kind finds its rows and unknown ones are unresolved', () => {
  const out = resolveDesignRefs({ refs: ['AS-01', '인터페이스 PostRepository', '규칙 INV-01', '경계 인증', 'AS-99', '인터페이스 Nope'], design, data });
  assert.deepEqual(out.unresolved, ['AS-99', '인터페이스 Nope']);
  const by = (ref) => out.resolved.filter((item) => item.ref === ref);
  assert.ok(by('AS-01')[0].rows.length >= 1);
  assert.deepEqual(by('인터페이스 PostRepository').map((item) => item.source).sort(), ['data.md', 'tactical-design.md']);
  assert.equal(by('규칙 INV-01')[0].rows.length, 1);
  assert.equal(by('경계 인증').length, 1);
});

test('findings: unresolved refs and an unreferenced AS are reported', () => {
  const body = ticket('- AS-99');
  const findings = referenceFindings({ ticket: 't', body, design, data, application: { t: ['AS-01'] } });
  assert.equal(findings.length, 2);
  assert.deepEqual(referenceFindings({ ticket: 't', body: ticket('- AS-01'), design, data, application: { t: ['AS-01'] } }), []);
});

test('plan-set structure: reference tickets are not compared with copies or auto-copied, legacy tickets are', () => {
  const body = ticket('- AS-01');
  assert.deepEqual(copyTacticalRows({ design, body }).copied ?? [], []);
  assert.equal(copyTacticalRows({ design, body }).body, body);
  const ok = tacticalCopyFindings({ design, data, plans: [{ id: 't', body }], applicationServices: { t: ['AS-01'] } });
  assert.deepEqual(ok, []);
  const bad = tacticalCopyFindings({ design, data, plans: [{ id: 't', body: ticket('- AS-99') }], applicationServices: { t: ['AS-01'] } });
  assert.ok(bad.length >= 1);
});

test('stage input builder renders current rows from the plan set files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'refs-'));
  await mkdir(join(root, 'docs/specs/p'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/p'), { recursive: true });
  await writeFile(join(root, 'docs/specs/p/tactical-design.md'), design);
  await writeFile(join(root, 'docs/implementation/p/data.md'), data);
  const rows = await designRowsForTicket({ root, planSetId: 'p', body: ticket('- AS-01\n- AS-99') });
  assert.match(rows, /writePost/);
  assert.match(rows, /AS-99/);
  assert.equal(await designRowsForTicket({ root, planSetId: 'p', body: '# t\n' }), null);
});

test('references are read without their spelling and a missing AS line is added', async () => {
  const { parseDesignRefs, addMissingReferences } = await import('../.harness/src/workflow/design-refs.mjs');
  const body = '# t\n\n## 설계 참조\n\n- `as-3`\n- 인터페이스 `SearchPort` (검색)\n- 규칙 inv-35 — note\n\n## 완료 기준\n\n- x\n';
  assert.deepEqual(parseDesignRefs(body), ['AS-3', '인터페이스 SearchPort', '규칙 INV-35']);
  const added = addMissingReferences(body, ['AS-3', 'AS-4']);
  assert.match(added, /- 규칙 inv-35 — note\n- AS-4\n\n## 완료 기준/);
  assert.equal(addMissingReferences(body, ['AS-3']), null);
});

test('resolve: a stored state is found by its interface, and a decision reaches every service it applies to, once per ticket', () => {
  const stored = `## 저장 상태

| 소유 컨텍스트 | 저장 상태 | 저장 인터페이스 | 근거 |
|---|---|---|---|
| 커뮤니티 | 게시글 | PostRepository (저장), PostQueryPort | AS-01 |

## 데이터 아키텍처

### 동시 수정 충돌: 낙관적 잠금

- 대상: 게시글 (AS-01, AS-02)
- 필요한 이유: 나중 저장이 앞 수정을 지운다
- 방식: 버전이 다르면 저장을 거절한다
- 보장과 한계: 재시도는 호출자가 한다
- 근거: [문서](https://example.test) — "a long enough quote"
- 대안: 없음 — 예시
`;
  const { resolved } = resolveDesignRefs({ refs: ['AS-01', '인터페이스 PostRepository', 'AS-99'], design, data: stored });
  assert.equal(resolved.filter((item) => item.source === 'data.md' && item.ref === '인터페이스 PostRepository').length, 1);
  const decision = resolved.filter((item) => item.heading.includes('낙관적 잠금'));
  assert.equal(decision.length, 1);
  assert.match(decision[0].rows.join('\n'), /버전이 다르면[\s\S]*재시도는 호출자가/);
  assert.doesNotMatch(decision[0].rows.join('\n'), /example\.test|대안/);
  assert.equal(resolveDesignRefs({ refs: ['AS-99'], design, data: stored.replace('AS-02', 'AS-99') }).unresolved.length, 1, 'a decision alone does not make a service exist');
});
