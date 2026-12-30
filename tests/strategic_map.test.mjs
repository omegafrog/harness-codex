import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalText, bareItems, bareRequirements, convertContextMap, missingFromGlossary, requirementsSkeleton, strategyErrors, subdomainRows, workspaceStrategyErrors } from '../.harness/src/workflow/strategic-map.mjs';
import { readContextAllocation } from '../.harness/src/workflow/domain-model-gate.mjs';
import { requirementsFingerprint } from '../.harness/src/workflow/requirements-approval-carry.mjs';
import { readRequirementIdDiff, recordRequirementIds } from '../.harness/src/workflow/requirements-id-diff.mjs';
import { isStageDocumentTarget } from '../.harness/src/workflow/stage-documents.mjs';
import { GATE_ERROR_CODES } from '../.harness/src/workflow/gate-error.mjs';
import { contextMap } from './support/context-map.mjs';

const PLAN = 'ps-1';
const old = ({ hotspot = '해결' } = {}) => `# 요구사항 명세: 게시판

- 상태: fixed

## 1. 서브도메인 후보

| SD | 이름 | 업무 범위 | 포함 업무 | 핵심 용어 후보 | 분리 이유(가설) | 분류 | 근거 | 상태 |
|---|---|---|---|---|---|---|---|---|
| SD-01 | 게시판 | 글을 쓰고 지운다 | BIZ-01, BIZ-02 | 글 | 한 업무다 | core | 차별점이다 — 출처: 요청 해석(에이전트 제안) | fixed |

### 1.1 바운디드 컨텍스트

| BC | 포함 SD·BIZ | 책임 | 소유 규칙·데이터 | 근거 | 비교한 대안 |
|---|---|---|---|---|---|
| community | SD-01의 BIZ-01 | 글 | INV-01 | 한 언어를 쓴다 | 하나로 합치기 |
| moderation | SD-01의 BIZ-02 | 조치 | INV-02 | 판단이 다르다 | 하나로 합치기 |

## 2. 업무

### BIZ-01 글 쓰기

- 업무 목적: 회원이 글을 남긴다
- 시작 조건: 회원이 글을 제출한다
- 응답: 글이 저장된다
- 업무 규칙:
  - INV-01 제목이 있어야 한다
- 이벤트 흐름:

  | 순서 | 행위자 | 명령 | 이벤트 ID | 도메인 이벤트 | 정책 ID | 정책 |
  |---|---|---|---|---|---|---|
  | 1 | 회원 | 글을 제출한다 | EVT-01 | 글이 게시됐다 | - | - |

### BIZ-02 글 지우기

- 시작 조건: 운영자가 지운다
- 업무 규칙:
  - INV-02 운영자만 지운다

## 3. 용어

| 용어 | 뜻 | 쓰지 않을 말 |
|---|---|---|
| 글 | 회원이 쓴 것 | - |

## 4. 서브도메인 간 이벤트

해당 없음 — 서브도메인이 하나다

## 5. hotspot

| HS | 질문 | 상태 |
|---|---|---|
| HS-01 | 누가 지우나 | ${hotspot} |

## 6. 공통

### 6.1 범위·비목표

- 글만 다룬다
`;
const MAP = `# 컨텍스트 맵

## 2. 경계

| Context ID | Bounded Context | 책임 | 포함 SD·BIZ | 출처 |
|---|---|---|---|---|
| community | 커뮤니티 | 글 | SD-01의 BIZ-01 | docs/specs/ps-1/requirements.md |
| moderation | 운영 | 조치 | SD-01의 BIZ-02 | docs/specs/ps-1/requirements.md |

## 3. 관계
`;
const business = ['BIZ-01', 'BIZ-02'];
const codes = (errors) => errors.map(({ code }) => code);

test('an older requirements.md keeps only business requirements, and its boundaries move to CONTEXT-MAP.md', () => {
  const bare = bareRequirements(old());
  assert.deepEqual([...bare.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1]), ['2. 업무', 'BIZ-01 글 쓰기', 'BIZ-02 글 지우기', '6. 공통', '6.1 범위·비목표']);
  assert.doesNotMatch(bare, /이벤트 흐름:|EVT-01|비교한 대안|글이 저장된다/);
  assert.match(bare, /INV-01 제목이 있어야 한다/);
  assert.match(bare, /- 시작 조건: 운영자가 지운다/, 'a BIZ without a purpose keeps the only sentence that says why it runs');
  assert.match(bare, /\]\(\.\.\/\.\.\/\.\.\/CONTEXT-MAP\.md\)/);
  assert.equal(bareRequirements(bare), bare, 'a separated document is left alone');
  const link = bare.split('\n').find((line) => line.includes('(../../../CONTEXT.md)'));
  for (const former of ['- 경계와 업무 흐름: [CONTEXT-MAP.md](../../../CONTEXT-MAP.md), [이벤트 그림](diagrams/events/)', '- 경계, 업무 흐름, 용어: [CONTEXT-MAP.md](../../../CONTEXT-MAP.md), [이벤트 그림](diagrams/events/), [CONTEXT.md](../../../CONTEXT.md)']) assert.equal(bareRequirements(bare.replace(link, former)), bare, 'an earlier link line becomes the current one');
  assert.match(bareRequirements(old({ hotspot: '열림' })), /## 5\. hotspot/, 'an open question stays until it is answered');

  const map = convertContextMap(MAP, old(), PLAN);
  assert.deepEqual(subdomainRows(map, PLAN).map((row) => [row.SD, row['업무 범위'], row['포함 업무'], row['근거']]), [['SD-01', '글을 쓰고 지운다', 'community(BIZ-01), moderation(BIZ-02)', '차별점이다 (요청 해석(에이전트 제안))']]);
  assert.match(map, /\| 경계 이유 \|/);
  assert.match(map, /\| 판단이 다르다 \|/);
  assert.doesNotMatch(map, /포함 SD·BIZ|하나로 합치기/);
  assert.equal(convertContextMap(map, old(), PLAN), map);
  assert.doesNotMatch(map, /\| 분류 \|/);
  const classed = `${MAP}\n## 서브도메인\n\n| 요구사항 | SD | 이름 | 업무 범위 | 포함 업무 | 분류 | 근거 | 상태 |\n|---|---|---|---|---|---|---|---|\n| docs/specs/ps-2/requirements.md | SD-01 | 결제 | 결제 | pay(BIZ-01) | core | 이유 | fixed |\n`;
  const added = convertContextMap(classed, old(), PLAN);
  assert.deepEqual([PLAN, 'ps-2'].map((id) => subdomainRows(added, id).map((row) => [row['분류'], row['상태']])), [[['core', 'fixed']], [['core', 'fixed']]], 'a map with the former class column keeps its shape');
  const allocation = (requirements, text) => [...readContextAllocation(requirements, text, PLAN).contexts];
  assert.deepEqual(allocation(bare, map), allocation(old(), MAP), 'tactical-design reads the same owner of each BIZ from the map');

  const json = { items: [{ id: 'BIZ-01', trigger: 'a', response: 'b' }, { id: 'BIZ-02', trigger: 'c' }] };
  assert.deepEqual(bareItems(json, old()).items, [{ id: 'BIZ-01' }, { id: 'BIZ-02', trigger: 'c' }]);
});

test('a term is found in the shape the project glossary uses', () => {
  const requirements = '## 3. 용어\n\n| 용어 | 뜻 | 쓰지 않을 말 |\n|---|---|---|\n| 보류 (community, BIZ-01) | 뜻 | - |\n| 행동에 담긴 질문 | 뜻 | - |\n\n## 6. 공통\n';
  assert.deepEqual(missingFromGlossary(requirements, '- **보류 (community)**: 뜻'), ['행동에 담긴 질문']);
  assert.deepEqual(missingFromGlossary(requirements, '| 용어 | 뜻 |\n|---|---|\n| `보류` | 뜻 |\n\n### 행동에 담긴 질문\n'), []);
  assert.deepEqual(missingFromGlossary(requirements, null), ['보류 (community, BIZ-01)', '행동에 담긴 질문']);
  assert.deepEqual(missingFromGlossary('## 6. 공통\n', ''), []);
});

test('moving the sections marks only the requirement that was edited as changed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'strategic-diff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await recordRequirementIds({ root, planSetId: PLAN, text: old() });
  const next = bareRequirements(old().replace('제목이 있어야', '제목과 본문이 있어야'));
  await recordRequirementIds({ root, planSetId: PLAN, text: next, previous: { fileText: old(), review: null } });
  assert.deepEqual(await readRequirementIdDiff({ root, planSetId: PLAN }), { removed_ids: [], changed_ids: ['INV-01'], added_ids: [] });
});

test('completion is refused while a BIZ has no single context or a term has no entry', () => {
  const check = (extra) => strategyErrors({ requirements: old(), contextMap: MAP, glossary: '- **글**: 회원이 쓴 것', planSetId: PLAN, business, ...extra });
  assert.deepEqual(codes(check({ glossary: '# 용어\n\n- **글쓴이**: 글을 쓴 회원' })), ['TERMS_NOT_IN_CONTEXT'], 'a term inside another word or sentence is no entry');
  assert.deepEqual(check(), []);

  const separated = { requirements: bareRequirements(old()) };
  const unplaced = check({ ...separated, contextMap: contextMap(PLAN, ['BIZ-01']) });
  assert.deepEqual(codes(unplaced), ['BIZ_CONTEXT_MISSING']);
  assert.equal(unplaced[0].id, 'BIZ-02');
  assert.deepEqual(codes(check({ ...separated, contextMap: contextMap('another-plan') })), ['BIZ_CONTEXT_MISSING'], 'ids are local to a plan set');
  assert.deepEqual(check({ ...separated, contextMap: contextMap(PLAN) }), []);
  assert.ok(GATE_ERROR_CODES.BIZ_CONTEXT_MISSING);
});

test('a document equal to the committed one owes nothing; a changed one does', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'strategic-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  await mkdir(join(root, `docs/specs/${PLAN}`), { recursive: true });
  await writeFile(join(root, `docs/specs/${PLAN}/requirements.md`), old());
  await writeFile(join(root, 'CONTEXT-MAP.md'), MAP);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x');
  const check = (requirements) => codes(workspaceStrategyErrors({ root, planSetId: PLAN, requirements, business }));
  assert.deepEqual(check(old()), []);
  assert.deepEqual(check(old().replace('제목이', '본문이')), ['TERMS_NOT_IN_CONTEXT']);
  const without = old().replace(/## 3\. 용어[\s\S]*?(?=## 4\.)/, '');
  assert.deepEqual(check(without), ['TERMS_NOT_IN_CONTEXT'], 'taking the table out by hand does not lose its terms');
  await writeFile(join(root, 'CONTEXT.md'), '- **글**: 회원이 쓴 것\n');
  assert.deepEqual(check(without), []);
  assert.deepEqual(check(old().replace('제목이', '본문이')), [], 'the entry in CONTEXT.md is read from the workspace');
  assert.equal(await readFile(join(root, 'CONTEXT-MAP.md'), 'utf8'), MAP, 'the check writes nothing');
});

test('discover writes only the discussion result, and requirements starts a new document from the request', () => {
  for (const [name, allowed] of [['stakeholder-analysis.md', true], ['requirements.md', false], ['requirements-review.md', false], ['requirements.json', false]]) assert.equal(isStageDocumentTarget('discover', PLAN, `docs/specs/${PLAN}/${name}`), allowed, name);
  assert.equal(isStageDocumentTarget('requirements', PLAN, `docs/specs/${PLAN}/requirements.md`), true);
  const text = requirementsSkeleton(PLAN, '글을 쓰고\n지운다');
  assert.match(text, /- 상태: draft\n- 경계, 용어: [\s\S]*\n## 목표\n[\s\S]*\n## 2\. 업무\n[\s\S]*\n> 글을 쓰고\n> 지운다\n$/);
  assert.equal(bareRequirements(text), text, 'already in the current shape');
});

test('the approval of a separated document covers its boundaries, and an older approval keeps matching', () => {
  const digest = (requirements, map) => requirementsFingerprint(approvalText(requirements, map, PLAN)).digest;
  assert.equal(digest(old(), MAP), digest(old(), `${MAP}\n다른 기록\n`));
  assert.equal(approvalText(old(), MAP, PLAN), old());
  const bare = bareRequirements(old()), map = convertContextMap(MAP, old(), PLAN);
  const approved = digest(bare, map);
  assert.notEqual(digest(bare, map.replace('community(BIZ-01), moderation(BIZ-02)', 'community(BIZ-01, BIZ-02)')), approved, 'a BIZ moved to another context');
  assert.notEqual(digest(bare, map.replace('글을 쓰고 지운다', '글을 쓴다')), approved, 'a narrowed subdomain');
  assert.equal(digest(bare, map.replace('판단이 다르다', '판단하는 사람이 다르다')), approved, 'the wording of a reason');
  assert.equal(digest(bare, `${map}\n| docs/specs/ps-2/requirements.md | SD-01 | 결제 |\n`), approved, "another plan set's row");
});

test('the stages that decide boundaries may write CONTEXT-MAP.md', () => {
  for (const [stage, allowed] of [['discover', false], ['requirements', true], ['interface', false], ['to-ticket', false]]) assert.equal(isStageDocumentTarget(stage, PLAN, 'CONTEXT-MAP.md'), allowed, stage);
});
