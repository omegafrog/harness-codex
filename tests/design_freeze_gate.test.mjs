import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { consumerWorkflow, reviewLedger, SETUP } from './support/consumer-workflow.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { TACTICAL_DESIGN_STAGES, designTargetBlocker } from '../.harness/src/workflow/worktree-stages.mjs';
import { resolveReplyTarget } from '../.harness/src/workflow/answer-text.mjs';
import { resumeStage } from '../.harness/src/workflow/stage-cli.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { DesignFreezeError, assertDesignFreezeGate, checkDesignFreeze, checkWorkspaceDesignFreeze, designNotFrozen, evaluateDesignFreezeGate, freezeFailureInstruction } from '../.harness/src/workflow/design-freeze-gate.mjs';
import { dependencyOwnerErrors, OWNER_REQUIRED_STAGES } from '../.harness/src/workflow/stage-reopen.mjs';
import { findExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = join(sourceRoot, '.harness/scripts/harness-design-freeze-check.mjs');

const REQUIREMENTS = `# 요구사항 명세

### BIZ-01 계산기 이용 (SD-01)

- 업무 주체: 사용자: 계산한다
- 업무 규칙:
  - INV-01 사칙연산을 한다
- 완료 조건:
  - AC-01 계산 결과를 본다

### BIZ-02 사용자 인증 (SD-02)

- 업무 주체: 사용자: 가입과 로그인을 한다
- 업무 규칙:
  - INV-03 이메일과 비밀번호로 가입하고 로그인한다
- 완료 조건:
  - AC-03 로그인에 성공한다

### BIZ-05 결제 정산 (SD-04)

- 업무 주체: 외부 결제 시스템
- 업무 규칙:
  - INV-09 외부 시스템이 정산한다

## 3. 용어
`;

const DESIGN = `# 전술 설계

## 1. 모델 후보

| 요구 | 소유 모델 |
|---|---|
| BIZ-05 | 외부 시스템 |

## 4. Application Service

| AS | 이름 | 업무 |
|---|---|---|
| AS-01 | 계산기 이용 | BIZ-01 |
| AS-02 | 사용자 가입 | BIZ-02 |
| AS-03 | 사용자 로그인 | BIZ-02 |

## 5. 통합 설계
`;

const API = (rows) => `# API\n\n| Method / path | 요청 | 성공 응답 | 근거 |\n|---|---|---|---|\n${rows.join('\n')}\n`;
const GOOD_ROWS = ['| `POST /calculations` | `{ "operator": "add" \\| "divide" }` | `200` | AS-01 (BIZ-01) |', '| `POST /auth/signup` | 입력 | `201` | AS-02 (BIZ-02, INV-03) |', '| `POST /auth/login` | 입력 | `200` | AS-03 |'];
const DATA = '# 데이터\n\n| 소유 컨텍스트 | 저장 상태 | 최소 값 | 근거 |\n|---|---|---|---|\n| 사용자 인증 | 사용자 | 이메일 | AS-02, INV-03 |\n| 계산 | 없음 | - | - |\n';
const TECHNOLOGY = `| 항목 | 판정 | 결정·근거 |
|---|---|---|
| runtime | SETTLED | Node.js 22.x |
| language-build | SETTLED | JavaScript ESM, npm |
| server-api | SETTLED | node:http, node src/server.mjs |
| ui | NOT_APPLICABLE | 인증 API만 제공한다 |
| storage | SETTLED | PostgreSQL 18 |
| storage-access | SETTLED | pg 8 |
| migration | SETTLED | psql로 버전 관리 SQL을 적용한다 |
| transactions | SETTLED | pg PoolClient 단일 트랜잭션 |
| outbound | SETTLED | pg 8로 인증 Repository를 연결한다 |
| unit-test-tool | SETTLED | node:test |
| unit-test-cli | SETTLED | node --test |
`;
const PORT = 'UserRepository | save(user: User) → UserId | auth 도메인 | AS-02 Auth.signup | 저장 실패를 반환한다';
const CONTEXT_DESIGN = `# 전술 설계

<!-- tactical-design: context-components-v1 -->

## BC calculator

| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |
|---|---|---|---|---|---|
| AS-01 | Calculator.calculate(input: Calculation) → Result | BIZ-01 | 계산한다 | 없음 — 읽기 | 없음 — 순수 계산 |

## BC auth

| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |
|---|---|---|---|---|---|
| AS-02 | Auth.signup(input: Signup) → UserId | BIZ-02 | UserRepository.save(user) | T1: User — 저장 직전에 시작 | UserRepository |
| AS-03 | Auth.login(input: Credentials) → Session | BIZ-02 | 인증한다 | 없음 — 읽기 | 없음 — 기존 인증 사용 |

| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 |
|---|---|---|---|---|
| ${PORT} |

## BC payment

| 모델 | 종류 | 업무 | 식별자 | 필드·구성 값 | 메서드 |
|---|---|---|---|---|---|
| Settlement | 외부 시스템 | BIZ-05 | settlementId | id: SettlementId | settle(input: Settlement) → Result |
`;
const DATA_WITH_BINDING = `${DATA}
## 인프라 바인딩

| 컨텍스트 | 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 | 인터페이스 경로 | 구현체 | 구현체 경로 | 기술·구현 선언 | 조립 위치 | 데이터 매핑 | 트랜잭션 공유 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| auth | ${PORT} | src/auth/domain/user-repository.ts | SqlUserRepository | src/auth/infra/sql-user-repository.ts | PostgreSQL INSERT users | src/server.ts의 wireAuth | User.email → users.email, 오류를 호출 실패로 변환 | AS-02의 T1 DbClient 공유 |
`;
const check = (documents) => checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: DESIGN, documents });
const found = (verdict) => verdict.errors.map((error) => [error.code, error.id, error.owner_stage]);

test('a fully traced design freezes, and tables that hold escaped pipes are still read', () => {
  assert.deepEqual(check({ api: API(GOOD_ROWS), data: DATA }), { ok: true, errors: [] });
  assert.deepEqual(check({}), { ok: true, errors: [] }, 'no API/UI/data tables: nothing to trace');
});

test('freeze requires concrete applicable stack decisions and a reason for omitted surfaces', () => {
  const documents = { api: API(GOOD_ROWS), data: DATA };
  const incomplete = TECHNOLOGY
    .replace('SETTLED | Node.js 22.x', 'UNRESOLVED | 애플리케이션이 없다')
    .replace('SETTLED | node:http, node src/server.mjs', 'NOT_APPLICABLE | 아직 framework를 선택하지 않았다')
    .replace('SETTLED | pg 8', 'SETTLED | 미정')
    .replace('SETTLED | node --test', 'SETTLED | -');
  assert.deepEqual(found(check({ ...documents, technology: incomplete })), ['runtime', 'server-api', 'storage-access', 'unit-test-cli'].map((area) => ['TECHNOLOGY_COVERAGE_INCOMPLETE', area, 'interface']));
  assert.deepEqual(found(check({ ...documents, technology: '# 미정\n' })), [['TECHNOLOGY_COVERAGE_MISSING', undefined, 'interface']]);
  assert.deepEqual(check({ ...documents, technology: TECHNOLOGY }), { ok: true, errors: [] });
  const frontendApproved = checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: DESIGN, documents: { ...documents, technology: TECHNOLOGY }, frontendApproved: true });
  assert.deepEqual(found(frontendApproved), [['TECHNOLOGY_COVERAGE_INCOMPLETE', 'ui', 'interface']]);
  const contextTechnology = TECHNOLOGY.replace('SETTLED | pg PoolClient 단일 트랜잭션', 'NOT_APPLICABLE | 트랜잭션이 없다')
    .replace('SETTLED | pg 8로 인증 Repository를 연결한다', 'NOT_APPLICABLE | 인터페이스가 없다');
  const components = checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: CONTEXT_DESIGN, documents: { api: API(GOOD_ROWS), data: DATA_WITH_BINDING, technology: contextTechnology } });
  assert.deepEqual(found(components), ['transactions', 'outbound'].map((area) => ['TECHNOLOGY_COVERAGE_INCOMPLETE', area, 'interface']));
});

test('context component design freezes with bindings for its actual outbound interfaces', () => {
  const checkComponents = (data, tacticalDesign = CONTEXT_DESIGN) => checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign, documents: { api: API(GOOD_ROWS), data } });
  const bindingId = 'auth / UserRepository';
  assert.deepEqual(checkComponents(DATA_WITH_BINDING), { ok: true, errors: [] });
  assert.deepEqual(found(checkComponents(DATA)), [['INFRASTRUCTURE_BINDING_MISSING', bindingId, 'interface']]);
  const incomplete = checkComponents(DATA_WITH_BINDING.replace('src/server.ts의 wireAuth', '미정'));
  assert.deepEqual(found(incomplete), [['INFRASTRUCTURE_BINDING_INCOMPLETE', bindingId, 'interface']]);
  assert.match(incomplete.errors[0].message, /조립 위치/);
  // Path shape, contract-field wording and signature differences are format notes, never refusals.
  assert.deepEqual(checkComponents(DATA_WITH_BINDING.replace('src/auth/infra/sql-user-repository.ts', '../infra/repository.ts')), { ok: true, errors: [] });
  assert.deepEqual(checkComponents(DATA_WITH_BINDING.replace('AS-02 Auth.signup', 'AS-03 Auth.login')), { ok: true, errors: [] });
  assert.deepEqual(checkComponents(DATA_WITH_BINDING.replace('save(user: User)', 'save(user: *User)')), { ok: true, errors: [] });
  // A gloss, backticks and spacing in the binding key still name the declared port.
  assert.deepEqual(checkComponents(DATA_WITH_BINDING.replace('| UserRepository |', '| `User Repository` (저장소) |')), { ok: true, errors: [] });
  const duplicate = DATA_WITH_BINDING.trim().split('\n').at(-1);
  assert.deepEqual(found(checkComponents(`${DATA_WITH_BINDING}${duplicate}\n`)), [['INFRASTRUCTURE_BINDING_DUPLICATE', bindingId, 'interface']]);
  assert.deepEqual(found(checkComponents(`${DATA_WITH_BINDING}${duplicate.replace('UserRepository', 'NewPort')}\n`)), [['INFRASTRUCTURE_BINDING_UNDECLARED', 'auth / NewPort', 'interface']]);
  const noPort = CONTEXT_DESIGN.replace(/^\| UserRepository .*\n/m, '').replace('UserRepository.save(user) | T1: User — 저장 직전에 시작 | UserRepository', '입력을 검증한다 | 없음 — 조회만 수행 | 없음 — 외부 호출 없음');
  assert.deepEqual(checkComponents('## 인프라 바인딩\n\n- 판정: 해당 없음 — 외부 호출 없이 계산한다.\n', noPort), { ok: true, errors: [] });
  assert.deepEqual(checkComponents('## 인프라 바인딩\n\n- 바인딩 없음: 해당 없음, 외부 호출 없이 계산한다.\n', noPort), { ok: true, errors: [] });
  assert.deepEqual(found(checkComponents('', noPort)), [['INFRASTRUCTURE_BINDING_MISSING', undefined, 'interface']]);
  assert.deepEqual(found(checkComponents('\x60\x60\x60md\n## 인프라 바인딩\n\n- 판정: 해당 없음 — 예시\n\x60\x60\x60\n', noPort)), [['INFRASTRUCTURE_BINDING_MISSING', undefined, 'interface']]);
});

test('an endpoint that no use case serves is UNTRACED_ITEM owned by tactical-api', () => {
  const invented = [...GOOD_ROWS, '| `POST /auth/logout` | 인증 정보 | `204` | BIZ-02 |', '| `GET /auth/session` | 인증 정보 | `200` | AS-09 |', '| `GET /admin` | - | `200` | INV-77 |'];
  const verdict = check({ api: API(invented), data: DATA });
  assert.equal(verdict.ok, false);
  assert.deepEqual(found(verdict), [['UNTRACED_ITEM', 'POST /auth/logout', 'interface'], ['UNTRACED_ITEM', 'GET /auth/session', 'interface'], ['UNTRACED_ITEM', 'GET /admin', 'interface']]);
  assert.match(verdict.errors[1].message, /AS-09/);
});

test('a table without the 근거 column leaves every endpoint and stored entity untraced', () => {
  const api = '| Method / path | 요청 | 성공 응답 |\n|---|---|---|\n| `POST /calculations` | x | `200` |\n';
  const data = '| 소유 컨텍스트 | 저장 상태 |\n|---|---|\n| 사용자 인증 | 사용자 |\n| 계산 | 없음 — 저장 안 함 |\n';
  const verdict = check({ api, data });
  assert.deepEqual(found(verdict).filter(([code]) => code === 'UNTRACED_ITEM').map(([, id, owner]) => [id, owner]), [['POST /calculations', 'interface'], ['사용자 인증 사용자', 'interface']], 'the 없음 row is not an entity');
  assert.match(check({ api }).errors[0].message, /no `근거` column/);
});

test('a stored entity and a screen must cite a use case or a requirement that exists', () => {
  const data = DATA.replace('AS-02, INV-03', 'AS-42');
  const ui = '| 화면 | 근거 |\n|---|---|\n| 로그인 | AS-03 |\n| 설정 | - |\n';
  assert.deepEqual(found(check({ data, ui })), [['UNTRACED_ITEM', '설정', 'interface'], ['REQUIREMENT_UNCOVERED', 'BIZ-01', 'interface'], ['UNTRACED_ITEM', '사용자 인증 사용자', 'interface']]);
});

test('a BIZ without a use case is REQUIREMENT_UNCOVERED owned by tactical-design, unless an external system owns it alone', () => {
  const without = DESIGN.replace(/^\| AS-0[23] .*\n/gm, '');
  const verdict = checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: without, documents: {} });
  assert.deepEqual(found(verdict), [['REQUIREMENT_UNCOVERED', 'BIZ-02', 'tactical-design']]);
});

test('a user-facing BIZ with use cases but no endpoint or screen is REQUIREMENT_UNCOVERED owned by tactical-api', () => {
  const verdict = check({ api: API(GOOD_ROWS.slice(0, 2)) });
  assert.deepEqual(found(verdict), []);
  const onlyCalculation = check({ api: API(GOOD_ROWS.slice(0, 1)) });
  assert.deepEqual(found(onlyCalculation), [['REQUIREMENT_UNCOVERED', 'BIZ-02', 'interface']]);
});

test('the gate is run only by the runner on the completed result of interface, and to-ticket does not start while it fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-freeze-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DESIGN);
  const api = join(root, 'docs/implementation/set/api.md');
  const technology = join(root, 'docs/implementation/set/technology.md');
  await writeFile(technology, TECHNOLOGY);
  const input = (skill, planSetId = 'set') => ({ skill, context: planSetId ? { plan_set_id: planSetId } : {} });
  const completed = { status: 'completed', code: 'OK' };

  await writeFile(api, API([...GOOD_ROWS, '| `POST /auth/logout` | 인증 정보 | `204` | BIZ-02 |']));
  // ADR-016 D4: the orchestrator-facing refusal names no gate code; the codes go to the failure-detail log.
  const { GATE_ERROR_CODES } = await import('../.harness/src/workflow/gate-error.mjs');
  const notFrozen = await designNotFrozen({ root, planSetId: 'set' });
  assert.match(notFrozen, /^DESIGN_NOT_FROZEN: .*1 finding\(s\) owned by interface/);
  for (const code of Object.keys(GATE_ERROR_CODES)) assert.ok(!notFrozen.includes(code), `${code} leaked: ${notFrozen}`);
  assert.match(await readFile(join(root, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8'), /UNTRACED_ITEM/);
  const verdict = await evaluateDesignFreezeGate({ root, input: input('interface'), envelope: completed });
  assert.deepEqual(found(verdict), [['UNTRACED_ITEM', 'POST /auth/logout', 'interface']]);
  await assert.rejects(assertDesignFreezeGate({ root, input: input('interface'), envelope: completed }), (error) => error instanceof DesignFreezeError && /^Design-freeze gate failed for interface with 1 finding\(s\) owned by interface/.test(error.message)
    && Object.keys(GATE_ERROR_CODES).every((code) => !error.message.includes(code)) && error.verdict.errors[0].code === 'UNTRACED_ITEM');
  // ADR-016 D3c: interface owns technology, API and data, so its own findings are repaired in place.
  assert.match(freezeFailureInstruction(verdict), /Repair your own document \(technology\.md, api\.md and data\.md\)/);
  assert.match(freezeFailureInstruction({ stage: 'interface', errors: [{ owner_stage: 'tactical-design' }] }), /blocked \/ DEPENDENCY_INCOMPLETE with result\.owner_stage tactical-design/);
  assert.match(freezeFailureInstruction({ stage: 'interface', errors: [{ owner_stage: 'tactical-design' }] }), /Never ask the user whether to include the item in scope/);
  assert.match(freezeFailureInstruction({ stage: 'interface', errors: [{ owner_stage: 'interface' }] }), /Repair your own document/);

  // Other stages, other statuses and a missing plan set never reach the gate.
  for (const stage of ['tactical-ui', 'context-boundary', 'to-ticket']) assert.equal(await evaluateDesignFreezeGate({ root, input: input(stage), envelope: completed }), null, stage);
  for (const envelope of [{ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }, { status: 'action_required', code: 'USER_DECISION_REQUIRED' }]) assert.equal(await evaluateDesignFreezeGate({ root, input: input('interface'), envelope }), null);
  assert.equal(await evaluateDesignFreezeGate({ root, input: input('interface', null), envelope: completed }), null);

  await writeFile(api, API(GOOD_ROWS));
  assert.equal(await designNotFrozen({ root, planSetId: 'set' }), null);
  assert.deepEqual(await assertDesignFreezeGate({ root, input: input('interface'), envelope: completed }), { stage: 'interface', ok: true, errors: [] });

  // A plan set that skipped the requirements flow, or has no tactical design to trace to, has nothing to check.
  await rm(join(root, 'docs/specs/set/tactical-design.md'));
  await writeFile(api, API(['| `POST /anything` | - | `200` | - |']));
  assert.deepEqual(await checkWorkspaceDesignFreeze({ root, planSetId: 'set' }), { ok: true, skipped: true, errors: [] });
});

test('tactical-api fails its own stage on placeholders and missing requirement trace, without needing data.md or technology.md', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-freeze-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DESIGN);
  const api = join(root, 'docs/implementation/set/api.md');
  const input = { skill: 'tactical-api', context: { plan_set_id: 'set' } };
  const completed = { status: 'completed', code: 'OK' };
  // tactical-api is a part of interface: its section check runs on demand, and no stage finish runs it (ADR-016 D4).
  assert.equal(await evaluateDesignFreezeGate({ root, input, envelope: completed }), null);
  const run = async (envelope = completed) => envelope.status === 'completed' ? { stage: 'tactical-api', ...(await checkWorkspaceDesignFreeze({ root, planSetId: 'set', only: 'tactical-api' })) } : null;

  await writeFile(api, `${API(GOOD_ROWS)}\n- region: unknown\n- identity 공급자 미정\n\`\`\`\nTBD in a fence is ignored\n\`\`\`\n`);
  const placeholders = await run();
  assert.deepEqual(placeholders.errors, []);
  assert.equal(placeholders.errors.every((error) => error.owner_stage === 'tactical-api'), true);
  await writeFile(api, `${API(GOOD_ROWS)}\n\n| 설정 | 값 |\n|---|---|\n| region | TBD |\n`);
  assert.match(freezeFailureInstruction(await run()), /Repair your own document \(api\.md\)/);

  await writeFile(api, `${API(GOOD_ROWS)}\n- 범위 밖: 요청 본문 크기 제한, CORS·CSRF 정책은 승인된 요구가 정하지 않아 미정\n- Non-goal: 운영 배포 방식 TBD\n`);
  assert.deepEqual(await run(), { stage: 'tactical-api', ok: true, errors: [] });
  await writeFile(api, `${API(GOOD_ROWS)}\n\n| 설정 | 값 |\n|---|---|\n| region | unknown |\n`);
  assert.deepEqual((await run()).errors.map((error) => error.code), ['PLACEHOLDER_REMAINS']);

  await writeFile(api, API([...GOOD_ROWS, '| `POST /auth/logout` | 인증 정보 | `204` | BIZ-02 |']));
  assert.deepEqual(found(await run()), [['UNTRACED_ITEM', 'POST /auth/logout', 'interface']]);
  await writeFile(api, API(GOOD_ROWS.slice(0, 1)));
  assert.deepEqual(found(await run()), [['REQUIREMENT_UNCOVERED', 'BIZ-02', 'interface']]);

  await writeFile(api, API(GOOD_ROWS));
  assert.deepEqual(await run(), { stage: 'tactical-api', ok: true, errors: [] });
  assert.equal(await run({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }), null);
});

// Finding 12: an endpoint's caller was a role ("가입한 이용자") that no traced BIZ names as its actor ("비회원 이용자").
const CALLER_REQUIREMENTS = `${REQUIREMENTS.replace('- 업무 주체: 사용자: 가입과 로그인을 한다', '- 업무 주체: 비회원 이용자: 계정을 만들 수 있다.')}`;
const CALLER_API = (rows) => `# API\n\n| Method / path | 요청 | 성공 응답 | 호출 주체 | 근거 |\n|---|---|---|---|---|\n${rows.join('\n')}\n`;

test('tactical-api fails an endpoint whose caller is not an actor of the BIZ it traces to, and skips when the column is absent', () => {
  const verdict = (api, requirements = CALLER_REQUIREMENTS) => found(checkDesignFreeze({ requirements, tacticalDesign: DESIGN, documents: { api } }));
  const rows = (signupCaller) => ['| `POST /calculations` | 입력 | `200` | 사용자 | AS-01 (BIZ-01) |', `| \`POST /auth/signup\` | 입력 | \`201\` | ${signupCaller} | AS-02 (BIZ-02, INV-03) |`, '| `POST /auth/login` | 입력 | `200` | 비회원 이용자 | AS-03 |'];
  assert.deepEqual(verdict(CALLER_API(rows('비회원 이용자 (로그인 불필요)'))), []);
  assert.deepEqual(verdict(CALLER_API(rows('가입한 이용자 (로그인 전)'))), []);
  assert.deepEqual(verdict(CALLER_API(rows('비회원 이용자, 관리자'))), []);
  assert.deepEqual(verdict(CALLER_API(rows('`비회원이용자`'))), []);
  // No `호출 주체` column, an empty cell, or a traced BIZ without an actor line: nothing to compare.
  assert.deepEqual(verdict(API(GOOD_ROWS)), []);
  assert.deepEqual(verdict(CALLER_API(rows('-'))), []);
  assert.deepEqual(verdict(CALLER_API(rows('가입한 이용자')), CALLER_REQUIREMENTS.replace('- 업무 주체: 비회원 이용자: 계정을 만들 수 있다.\n', '')), []);
});

test('tactical-api finish surfaces a gap owned by an earlier stage, but not one owned by tactical-data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-freeze-api-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), `${REQUIREMENTS.replace('\n## 3. 용어', '### BIZ-07 기록 보관 (SD-05)\n\n- 업무 주체: 사용자: 보관한다\n\n## 3. 용어')}`);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DESIGN);
  await writeFile(join(root, 'docs/implementation/set/api.md'), API(GOOD_ROWS));
  await writeFile(join(root, 'docs/implementation/set/data.md'), '# 데이터\n\n| 소유 컨텍스트 | 저장 상태 | 최소 값 | 근거 |\n|---|---|---|---|\n| 기록 | 기록 | 값 | AS-99 |\n');
  const verdict = await checkWorkspaceDesignFreeze({ root, planSetId: 'set', only: 'tactical-api' });
  assert.deepEqual(found(verdict), [['REQUIREMENT_UNCOVERED', 'BIZ-07', 'tactical-design']]);
  assert.match(freezeFailureInstruction(verdict), /DEPENDENCY_INCOMPLETE/);
});

test('the command prints the verdict and fails the process on a failing design', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'design-freeze-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = { requirements: join(directory, 'requirements.md'), design: join(directory, 'tactical-design.md'), api: join(directory, 'api.md') };
  await writeFile(files.requirements, REQUIREMENTS);
  await writeFile(files.design, DESIGN);
  await writeFile(files.api, API(GOOD_ROWS));
  const run = () => spawnSync(process.execPath, [SCRIPT, '--requirements', files.requirements, '--tactical-design', files.design, '--api', files.api], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  await writeFile(files.api, API([...GOOD_ROWS, '| `GET /auth/session` | 인증 정보 | `200` | BIZ-02 |']));
  const failed = run();
  assert.equal(failed.status, 1);
  assert.deepEqual(JSON.parse(failed.stdout).errors.map((error) => [error.code, error.owner_stage]), [['UNTRACED_ITEM', 'interface']]);
  const relative = spawnSync(process.execPath, [SCRIPT, '--workspace-root', 'relative'], { encoding: 'utf8' });
  assert.equal(relative.status, 1);
  assert.match(relative.stderr, /absolute path/);
});

test('to-ticket can identify an earlier owner for a design gap discovered during ticket splitting', () => {
  assert.equal(OWNER_REQUIRED_STAGES.includes('to-ticket'), true);
  const owned = dependencyOwnerErrors({ skill: 'to-ticket', raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-api', dependency_gap: 'GET /data-bundles is absent from api.md' } } });
  assert.equal(owned, null);
  assert.equal(dependencyOwnerErrors({ skill: 'to-ticket', raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: {} } })[0].path, '$.result.owner_stage');
  assert.equal(dependencyOwnerErrors({ skill: 'to-ticket', raw: { status: 'blocked', code: 'INPUT_MISSING', result: {} } }), null);
  assert.equal(dependencyOwnerErrors({ skill: 'tactical-data', raw: { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-api', dependency_gap: 'x' } } }), null);
});

test('the guidance forbids new scope in every tactical and implementation-design stage', async () => {
  const read = (path) => readFile(join(sourceRoot, path), 'utf8');
  const shared = await read('.harness/internal-skills/domain-model/references/deepening.md');
  assert.match(shared, /요구의 범위를 추가하지 않는다\.[\s\S]*범위 추가는 사용자가 요구사항 단계에서 결정한다/);
  for (const stage of ['domain-model', 'aggregate-design', 'application-service', 'context-boundary']) assert.match(await read(`.harness/internal-skills/${stage}/GUIDE.md`), /deepening\.md/, stage);
  for (const stage of ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data']) assert.match(await read(`.harness/internal-skills/${stage}/GUIDE.md`), /## 범위 추가 금지[\s\S]*범위 질문/, stage);
  assert.match(await read('.harness/internal-skills/tactical-api/GUIDE.md'), /`근거` 열[\s\S]*UNTRACED_ITEM/);
  const toTicket = await read('.harness/internal-skills/to-ticket/GUIDE.md');
  assert.match(toTicket, /DEPENDENCY_INCOMPLETE/);
  assert.match(toTicket, /orchestrator reopens the named owner/);
});

test('update restores the design-freeze gate of an installed consumer, Doctor requires it and Git ignores it', async (t) => {
  const { primary } = await consumerWorkflow(t, '계산기 웹 앱을 만든다');
  const git = (...args) => spawnSync('git', ['-C', primary, ...args], { encoding: 'utf8' }).stdout;
  const assets = [
    '.harness/src/workflow/design-freeze-gate.mjs',
    '.harness/scripts/harness-design-freeze-check.mjs',
    '.harness/internal-skills/tactical-data/GUIDE.md',
    '.harness/internal-skills/to-ticket/references/split.md',
  ];
  const projectFile = 'docs/contracts/README.md';
  await mkdir(join(primary, 'docs/contracts'), { recursive: true });
  await writeFile(join(primary, projectFile), '소비 프로젝트 계약\n');
  for (const path of assets) assert.equal(await readFile(join(primary, path), 'utf8'), await readFile(join(sourceRoot, path), 'utf8'), `a fresh install has ${path}`);
  const lockPath = join(primary, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  for (const path of assets) { await unlink(join(primary, path)); delete lock.files[path]; }
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const missing = (await runDoctor({ root: primary, sourceRoot })).diagnostics.filter((item) => item.code === 'execution_asset_missing').map((item) => item.path);
  for (const path of assets) assert.ok(missing.includes(join(primary, path)), `Doctor requires ${path}`);
  await updateProject({ sourceRoot, targetRoot: primary });
  for (const path of assets) {
    assert.ok(existsSync(join(primary, path)), `update installs ${path}`);
    assert.ok(JSON.parse(await readFile(lockPath, 'utf8')).files[path], `update records ${path}`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/);
  }
  assert.equal((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.equal(git('status', '--short', '--untracked-files=all').trim(), `?? ${projectFile}`, 'only the project-owned file appears in Git status');
  assert.equal(await readFile(join(primary, projectFile), 'utf8'), '소비 프로젝트 계약\n');
  for (const stage of ['tactical-api', 'tactical-data']) assert.match(await readFile(join(primary, `.harness/internal-skills/${stage}/GUIDE.md`), 'utf8'), /## 범위 추가 금지/, `the installed ${stage} guide forbids new scope`);
  assert.match(await readFile(join(primary, '.harness/internal-skills/domain-model/references/deepening.md'), 'utf8'), /요구의 범위를 추가하지 않는다/);
  const cli = (requirements, tacticalDesign, api, data) => {
    const args = ['--requirements', requirements, '--tactical-design', tacticalDesign, '--api', api, '--data', data].map((arg) => arg.startsWith('--') ? arg : join(primary, arg));
    return spawnSync(process.execPath, [join(primary, '.harness/scripts/harness-design-freeze-check.mjs'), ...args], { cwd: primary, encoding: 'utf8' });
  };
  const fixture = ['requirements.md', 'tactical-design.md', 'api.md', 'data.md'];
  for (const [index, content] of [REQUIREMENTS, CONTEXT_DESIGN, API(GOOD_ROWS), DATA_WITH_BINDING.replace('src/server.ts의 wireAuth', '-')].entries()) {
    await writeFile(join(primary, fixture[index]), content);
  }
  const incomplete = cli(...fixture);
  assert.equal(incomplete.status, 1, incomplete.stderr);
  assert.deepEqual(found(JSON.parse(incomplete.stdout)), [['INFRASTRUCTURE_BINDING_INCOMPLETE', 'auth / UserRepository', 'interface']]);
  await writeFile(join(primary, 'data.md'), DATA_WITH_BINDING);
  const complete = cli(...fixture);
  assert.equal(complete.status, 0, complete.stderr);
  assert.deepEqual(JSON.parse(complete.stdout), { ok: true, errors: [] });
});

test('failed ticket execution can revise interface when its reviewed design is stale', async (t) => {
  const flow = await consumerWorkflow(t, '커뮤니티 로그인을 구현한다');
  const { workspace, planSetId, treeGit, runStage, passDesignReviews, beginStage, submitStage, finishStage, invoke } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const seeded = await state();
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', result_ref: `runtime/executions/${stage}/result.json`, merged_duties: true };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  const spec = `docs/specs/${planSetId}`;
  await mkdir(join(workspace, spec), { recursive: true });
  await writeFile(join(workspace, spec, 'requirements.md'), REQUIREMENTS);
  await writeFile(join(workspace, spec, 'tactical-design.md'), CONTEXT_DESIGN);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'design fixtures');
  const impl = `docs/implementation/${planSetId}`;
  const api = `${impl}/api.md`;
  const invented = API([...GOOD_ROWS, '| `POST /auth/logout` | 인증 정보 | `204` | BIZ-02 |']);
  const technology = `${impl}/technology.md`;
  // ADR-016 D3c: interface writes technology, API and data in one stage; the freeze gate rejects an untraced endpoint and a
  // missing infrastructure binding in the same finish, and nothing is recorded.
  const binding = await beginStage('interface');
  await submitStage(binding, { files: { [technology]: TECHNOLOGY, [api]: invented, [`${impl}/data.md`]: DATA }, summary: '인터페이스' });
  const rejected = finishStage(binding);
  assert.equal(rejected.status, 1, rejected.stdout);
  const verdict = JSON.parse(rejected.stdout);
  assert.equal(verdict.gate, 'design_freeze_check');
  assert.equal(verdict.stage, 'interface');
  assert.deepEqual(found(verdict).sort(), [['INFRASTRUCTURE_BINDING_MISSING', 'auth / UserRepository', 'interface'], ['UNTRACED_ITEM', 'POST /auth/logout', 'interface']]);
  assert.equal((await state()).stages['interface'].status, 'running', 'nothing was recorded');
  await submitStage(binding, { files: { [technology]: TECHNOLOGY, [api]: API(GOOD_ROWS), [`${impl}/data.md`]: DATA_WITH_BINDING }, summary: '인프라 바인딩 확정' });
  const unreviewed = finishStage(binding);
  assert.equal(JSON.parse(unreviewed.stdout).gate, 'tactical_contract_review', 'a complete-looking contract still requires independent review');
  const reviewers = new Map();
  const hook = async (event, result, agent = 'independent-reviewer', omitTranscript = false) => {
    if (!reviewers.has(agent)) {
      const id = randomUUID(), parent = randomUUID(), sessions = join(process.env.CODEX_HOME, 'sessions');
      await mkdir(sessions, { recursive: true });
      const transcript = join(sessions, `rollout-test-${id}.jsonl`);
      await writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace, parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 2, agent_role: 'tactical_contract_reviewer' } } } } }) + '\n');
      reviewers.set(agent, { id, transcript });
    }
    const { id, transcript } = reviewers.get(agent);
    const outcome = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: binding.prepared.input.execution_id, HARNESS_SESSION_DIR: join(workspace, '.io') }, input: JSON.stringify({ hook_event_name: event, session_id: 'review-session', agent_id: id, agent_type: 'tactical_contract_reviewer', ...(!omitTranscript ? { agent_transcript_path: transcript } : {}), cwd: workspace, ...(result ? { last_assistant_message: JSON.stringify(await reviewLedger(workspace, binding.prepared.input.execution_id, result)) } : {}) }) });
    assert.equal(outcome.status, 0, outcome.stderr);
  };
  await hook('SubagentStart', null, 'stale-reviewer');
  await writeFile(join(workspace, 'app.txt'), 'changed during review\n');
  await hook('SubagentStop', { verdict: 'pass', findings: [] }, 'stale-reviewer');
  assert.equal(JSON.parse(finishStage(binding).stdout).gate, 'tactical_contract_review', 'a source change during review is rejected');
  await writeFile(join(workspace, 'app.txt'), 'baseline\n');
  await hook('SubagentStart', null, 'missing-transcript');
  await hook('SubagentStop', { verdict: 'pass', findings: [] }, 'missing-transcript', true);
  // This is the fourth rejection of the execution, past the repair cap: the envelope stops asking for a retry, while the persisted feedback keeps the structured reason.
  const exhausted = JSON.parse(finishStage(binding).stdout);
  assert.equal(exhausted.status, 'repair_exhausted');
  const persisted = JSON.parse(await readFile(exhausted.feedback_path, 'utf8'));
  assert.equal(persisted.gate_rejections.at(-1).errors[0].reason, 'UNVERIFIED', 'Codex reviewer without a readable transcript is rejected');
  await hook('SubagentStart');
  await hook('SubagentStop', { verdict: 'pass', findings: [] });
  await passDesignReviews(binding.prepared.input.execution_id); // the design consistency sweep runs on the same snapshot
  assert.equal(invoke(workspace, 'harness-native-stage.mjs', ['finish', ...binding.base]).code, 'OK');
  assert.equal(invoke(workspace, 'harness-design-freeze-check.mjs', ['--workspace-root', workspace]).ok, true, 'the installed command agrees with the runner');

  // to-ticket starts on a frozen design, and not once a document changed to add scope after the freeze.
  await writeFile(join(workspace, api), invented);
  await writeFile(join(workspace, technology), TECHNOLOGY.replace('SETTLED | pg 8', 'PARTIAL | 드라이버 미정'));
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'scope added after the freeze');
  const approval = await flow.approveDesign();
  const refused = prepare('--stage-id', 'to-ticket', ...approval);
  assert.notEqual(refused.status, 0, refused.stdout);
  const explained = JSON.parse(refused.stderr.trim().split('\n').pop());
  assert.equal(explained.code, 'DESIGN_NOT_FROZEN', refused.stderr);
  assert.match(explained.why, /finding\(s\) owned by interface/);
  assert.doesNotMatch(refused.stderr, /TECHNOLOGY_COVERAGE_INCOMPLETE/);
  assert.match(await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8'), /TECHNOLOGY_COVERAGE_INCOMPLETE/);
  assert.match(await readFile(join(workspace, ".io/runtime/orchestrator/failure-detail.jsonl"), "utf8"), /UNTRACED_ITEM/);
  await writeFile(join(workspace, api), API(GOOD_ROWS));
  await writeFile(join(workspace, technology), TECHNOLOGY);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'scope removed');
  const started = await beginStage('to-ticket');
  assert.equal(started.prepared.input.skill, 'to-ticket');

  await submitStage(started, { status: 'failed', code: 'EXECUTION_ERROR', summary: 'writer did not compose answer-input.md' });
  const failed = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...started.base]);
  assert.equal(failed.code, 'EXECUTION_ERROR');
  const before = await state();
  const evidence = before.stages['to-ticket'];
  const fresh = prepare('--stage-id', 'interface', '--user-revision', 'true', '--feedback', '독립 검토 이후 변경된 설계를 다시 검토한다');
  assert.notEqual(fresh.status, 0, 'a failed ticket alone does not permit bypassing the current stage');
  assert.match(fresh.stderr, /PREVIOUS_RESULT_MISSING/);
  // Historical worktrees record the completed interface under its former tactical-data identity.
  const oldInput = await findExecutionInput(workspace, binding.prepared.input.execution_id);
  const legacyPath = oldInput.path.replace('/interface/', '/tactical-data/');
  await mkdir(join(workspace, legacyPath, '..'), { recursive: true });
  await writeFile(join(workspace, legacyPath), JSON.stringify({ ...oldInput.input, skill: 'tactical-data', context: { ...oldInput.input.context, stage_id: 'tactical-api' } }));
  await rm(join(workspace, oldInput.path));
  await writeFile(join(workspace, 'app.txt'), 'source changed after review\n');
  const mismatched = prepare('--stage-id', 'interface', '--user-revision', 'true', '--feedback', '독립 검토 이후 변경된 설계를 다시 검토한다');
  assert.notEqual(mismatched.status, 0, 'a different legacy skill and stage do not identify the same execution');
  assert.match(mismatched.stderr, /Feedback target does not match stage state/);
  await writeFile(join(workspace, legacyPath), JSON.stringify({ ...oldInput.input, skill: 'tactical-data', context: { ...oldInput.input.context, stage_id: 'tactical-data' } }));
  for (const name of ['return.json', 'result.json']) {
    const file = join(workspace, '.io/runtime/executions', binding.prepared.input.execution_id, name);
    const record = JSON.parse(await readFile(file, 'utf8'));
    record.skill = 'tactical-data';
    if (record.result) record.result.skill = 'tactical-data';
    await writeFile(file, JSON.stringify(record));
  }
  const revised = prepare('--stage-id', 'interface', '--user-revision', 'true', '--feedback', '독립 검토 이후 변경된 설계를 다시 검토한다');
  assert.equal(revised.status, 0, revised.stderr);
  const input = JSON.parse(revised.stdout).input;
  assert.equal(input.context.user_revision, true);
  assert.equal(input.context.contract_revalidation_from, binding.prepared.input.execution_id);
  assert.equal((await state()).stages['to-ticket'].execution_id, evidence.execution_id);
  invoke(workspace, 'harness-native-stage.mjs', ['start', '--root', workspace, '--worktree-ref', flow.tree.worktree_ref, '--execution-id', input.execution_id]);
  const after = await state();
  assert.equal(after.stages.interface.status, 'running');
  assert.equal(after.stages['to-ticket'].execution_id, evidence.execution_id);
  assert.equal(after.stages['to-ticket'].stale.reason, 'contract_revalidation');
});

test('installed consumer: interface must complete a binding, and to-ticket only starts on a frozen context component design', async (t) => {
  const flow = await consumerWorkflow(t, '커뮤니티 로그인을 구현한다');
  const { workspace, planSetId, treeGit, runStage, passDesignReviews, beginStage, submitStage, finishStage, invoke } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const seeded = await state();
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', result_ref: `runtime/executions/${stage}/result.json`, merged_duties: true };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  const spec = `docs/specs/${planSetId}`;
  await mkdir(join(workspace, spec), { recursive: true });
  await writeFile(join(workspace, spec, 'requirements.md'), REQUIREMENTS);
  await writeFile(join(workspace, spec, 'tactical-design.md'), CONTEXT_DESIGN);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'design fixtures');
  const impl = `docs/implementation/${planSetId}`;
  const api = `${impl}/api.md`;
  const invented = API([...GOOD_ROWS, '| `POST /auth/logout` | 인증 정보 | `204` | BIZ-02 |']);
  const technology = `${impl}/technology.md`;
  // ADR-016 D3c: interface writes technology, API and data in one stage; the freeze gate rejects an untraced endpoint and a
  // missing infrastructure binding in the same finish, and nothing is recorded.
  const binding = await beginStage('interface');
  await submitStage(binding, { files: { [technology]: TECHNOLOGY, [api]: invented, [`${impl}/data.md`]: DATA }, summary: '인터페이스' });
  const rejected = finishStage(binding);
  assert.equal(rejected.status, 1, rejected.stdout);
  const verdict = JSON.parse(rejected.stdout);
  assert.equal(verdict.gate, 'design_freeze_check');
  assert.equal(verdict.stage, 'interface');
  assert.deepEqual(found(verdict).sort(), [['INFRASTRUCTURE_BINDING_MISSING', 'auth / UserRepository', 'interface'], ['UNTRACED_ITEM', 'POST /auth/logout', 'interface']]);
  assert.equal((await state()).stages['interface'].status, 'running', 'nothing was recorded');
  await submitStage(binding, { files: { [technology]: TECHNOLOGY, [api]: API(GOOD_ROWS), [`${impl}/data.md`]: DATA_WITH_BINDING }, summary: '인프라 바인딩 확정' });
  const unreviewed = finishStage(binding);
  assert.equal(JSON.parse(unreviewed.stdout).gate, 'tactical_contract_review', 'a complete-looking contract still requires independent review');
  const reviewers = new Map();
  const hook = async (event, result, agent = 'independent-reviewer', omitTranscript = false) => {
    if (!reviewers.has(agent)) {
      const id = randomUUID(), parent = randomUUID(), sessions = join(process.env.CODEX_HOME, 'sessions');
      await mkdir(sessions, { recursive: true });
      const transcript = join(sessions, `rollout-test-${id}.jsonl`);
      await writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace, parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 2, agent_role: 'tactical_contract_reviewer' } } } } }) + '\n');
      reviewers.set(agent, { id, transcript });
    }
    const { id, transcript } = reviewers.get(agent);
    const outcome = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: binding.prepared.input.execution_id, HARNESS_SESSION_DIR: join(workspace, '.io') }, input: JSON.stringify({ hook_event_name: event, session_id: 'review-session', agent_id: id, agent_type: 'tactical_contract_reviewer', ...(!omitTranscript ? { agent_transcript_path: transcript } : {}), cwd: workspace, ...(result ? { last_assistant_message: JSON.stringify(await reviewLedger(workspace, binding.prepared.input.execution_id, result)) } : {}) }) });
    assert.equal(outcome.status, 0, outcome.stderr);
  };
  await hook('SubagentStart', null, 'stale-reviewer');
  await writeFile(join(workspace, 'app.txt'), 'changed during review\n');
  await hook('SubagentStop', { verdict: 'pass', findings: [] }, 'stale-reviewer');
  assert.equal(JSON.parse(finishStage(binding).stdout).gate, 'tactical_contract_review', 'a source change during review is rejected');
  await writeFile(join(workspace, 'app.txt'), 'baseline\n');
  await hook('SubagentStart', null, 'missing-transcript');
  await hook('SubagentStop', { verdict: 'pass', findings: [] }, 'missing-transcript', true);
  // This is the fourth rejection of the execution, past the repair cap: the envelope stops asking for a retry, while the persisted feedback keeps the structured reason.
  const exhausted = JSON.parse(finishStage(binding).stdout);
  assert.equal(exhausted.status, 'repair_exhausted');
  const persisted = JSON.parse(await readFile(exhausted.feedback_path, 'utf8'));
  assert.equal(persisted.gate_rejections.at(-1).errors[0].reason, 'UNVERIFIED', 'Codex reviewer without a readable transcript is rejected');
  await hook('SubagentStart');
  await hook('SubagentStop', { verdict: 'pass', findings: [] });
  await passDesignReviews(binding.prepared.input.execution_id); // the design consistency sweep runs on the same snapshot
  assert.equal(invoke(workspace, 'harness-native-stage.mjs', ['finish', ...binding.base]).code, 'OK');
  assert.equal(invoke(workspace, 'harness-design-freeze-check.mjs', ['--workspace-root', workspace]).ok, true, 'the installed command agrees with the runner');

  // to-ticket starts on a frozen design, and not once a document changed to add scope after the freeze.
  await writeFile(join(workspace, api), invented);
  await writeFile(join(workspace, technology), TECHNOLOGY.replace('SETTLED | pg 8', 'PARTIAL | 드라이버 미정'));
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'scope added after the freeze');
  const approval = await flow.approveDesign();
  const refused = prepare('--stage-id', 'to-ticket', ...approval);
  assert.notEqual(refused.status, 0, refused.stdout);
  const explained = JSON.parse(refused.stderr.trim().split('\n').pop());
  assert.equal(explained.code, 'DESIGN_NOT_FROZEN', refused.stderr);
  assert.match(explained.why, /finding\(s\) owned by interface/);
  assert.doesNotMatch(refused.stderr, /TECHNOLOGY_COVERAGE_INCOMPLETE/);
  assert.match(await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8'), /TECHNOLOGY_COVERAGE_INCOMPLETE/);
  assert.match(await readFile(join(workspace, ".io/runtime/orchestrator/failure-detail.jsonl"), "utf8"), /UNTRACED_ITEM/);
  await writeFile(join(workspace, api), API(GOOD_ROWS));
  await writeFile(join(workspace, technology), TECHNOLOGY);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'scope removed');
  const started = await beginStage('to-ticket');
  assert.equal(started.prepared.input.skill, 'to-ticket');

  // A post-freeze decision gap found during decomposition returns to its owner; an old part id (tactical-api) names interface.
  await submitStage(started, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: '사용자가 정한 조회 API가 설계에 없다', resultExtra: { owner_stage: 'tactical-api', dependency_gap: 'api.md에 사용자가 정한 GET /data-bundles와 GeoJSON 사각형 교차 규칙이 없다' } });
  const blockedTicket = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...started.base]);
  assert.equal(blockedTicket.code, 'DEPENDENCY_INCOMPLETE');
  assert.match(blockedTicket.next, new RegExp(`launch --stage-id interface --reopen-for ${started.prepared.input.execution_id}`));
  await writeFile(join(workspace, 'app.txt'), 'source changed after design review\n');
  const resumedWithStaleSource = prepare('--stage-id', 'to-ticket', '--feedback', '계획을 이어서 검토한다');
  assert.notEqual(resumedWithStaleSource.status, 0);
  assert.match(resumedWithStaleSource.stderr, /design or source changed after the independent review/);
  await writeFile(join(workspace, 'app.txt'), 'baseline\n');
  const reopenedTicketOwner = await beginStage('interface', { extraArgs: ['--reopen-for', started.prepared.input.execution_id] });
  assert.equal(reopenedTicketOwner.prepared.input.context.reopen.blocked_stage, 'to-ticket');
  const staleState = await state();
  assert.ok(staleState.stages['to-ticket'].stale);
});

test('installed consumer: approving the design relaunches a to-ticket whose revision wait the upstream re-run superseded', async (t) => {
  const flow = await consumerWorkflow(t, '커뮤니티 로그인을 구현한다');
  const { workspace, planSetId, treeGit, runStage } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const impl = `docs/implementation/${planSetId}`;
  await mkdir(join(workspace, impl), { recursive: true });
  await mkdir(join(workspace, `docs/specs/${planSetId}`), { recursive: true });
  await writeFile(join(workspace, `docs/specs/${planSetId}/requirements.md`), REQUIREMENTS);
  await writeFile(join(workspace, `docs/specs/${planSetId}/tactical-design.md`), CONTEXT_DESIGN);
  await writeFile(join(workspace, impl, 'api.md'), API(GOOD_ROWS));
  await writeFile(join(workspace, impl, 'data.md'), DATA_WITH_BINDING);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'frozen design');
  const seeded = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', result_ref: `runtime/executions/${stage}/result.json`, merged_duties: true };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  await runStage('interface', { files: { [`${impl}/technology.md`]: TECHNOLOGY } });
  const ran = JSON.parse(await readFile(statePath, 'utf8')).stages.interface;
  const mark = { owner_stage: 'interface', blocked_stage: 'tactical-code', reopened_for: ran.execution_id, rerun_order: ['interface', 'to-ticket', 'tracker-publish', 'tactical-code'], marked_at: '2026-12-02T09:20:36Z', reason: 'contract_revalidation' };
  const seed = async (ticket, extra = {}) => {
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    state.stages['interface'] = { ...ran, status: 'completed', code: 'OK', finished_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T10:00:00Z' };
    state.stages['to-ticket'] = ticket;
    state.stages['tracker-publish'] = { status: 'completed', code: 'OK', finished_at: '2026-11-29T10:20:00Z', stale: mark, result_ref: 'runtime/executions/tp/result.json', execution_id: 'tracker-publish-1' };
    state.current_stage = 'interface';
    Object.assign(state, extra);
    await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  };
  const waiting = { status: 'waiting', code: 'SPEC_REVISION_REQUIRED', execution_id: 'to-ticket-old', finished_at: '2026-11-29T10:13:16Z', updated_at: '2026-11-29T10:13:16Z', result_ref: 'runtime/executions/to-ticket-old/result.json', stale: mark };
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const approval = await flow.approveDesign();
  // Genuine user feedback on a waiting stage that is not a matching revision wait is still refused.
  await seed({ ...waiting, code: 'USER_DECISION_REQUIRED', stale: undefined });
  const refused = prepare('--stage-id', 'to-ticket', '--feedback', '이렇게 바꿔라');
  assert.notEqual(refused.status, 0);
  // A revision wait that is not stale keeps blocking the approval; a stale one is superseded by the upstream re-run.
  const { designTargetBlocker } = await import('../.harness/src/workflow/worktree-stages.mjs');
  assert.deepEqual(designTargetBlocker({ 'to-ticket': { ...waiting, stale: undefined } }, 'interface'), { stage: 'to-ticket', code: 'SPEC_REVISION_REQUIRED', owner: null });
  assert.equal(designTargetBlocker({ 'to-ticket': { ...waiting, finished_at: '2026-11-29T10:13:16Z' } }, 'interface'), null);
  // A stale revision wait is a fresh run for the upstream change.
  await seed(waiting);
  const launched = prepare('--stage-id', 'to-ticket', ...approval);
  assert.equal(launched.status, 0, launched.stderr.slice(-300));
  const { input } = JSON.parse(launched.stdout);
  assert.equal(input.skill, 'to-ticket');
  assert.equal(input.context.revalidation_mark, ran.execution_id);
  assert.equal(input.context.reopen, undefined, 'not an edit forward from the superseded wait');
  assert.equal(input.input_refs.some((ref) => ref.kind === 'previous_execution_result'), false);
  const genuine = prepare('--stage-id', 'to-ticket', '--feedback', '직접 고쳐라');
  assert.notEqual(genuine.status, 0, 'user feedback on the superseded wait is still refused');
});

const FIELD_API = (loginFields) => `# API\n\n| Method / path | 요청 | 성공 응답 | 응답 필드 | 근거 |\n|---|---|---|---|---|\n| \`POST /calculations\` | 입력 | \`200\` | \`result\` | AS-01 (BIZ-01) |\n| \`POST /auth/signup\` | 입력 | \`201\` | \`userId\` | AS-02 (BIZ-02, INV-03) |\n| \`POST /auth/login\` | 입력 | \`200\` | ${loginFields} | AS-03 |\n`;
const FIELD_UI = (as = 'AS-03') => `# UI\n\n| 화면 | AS | 필요 응답 필드 | 근거 |\n|---|---|---|---|\n| 계산 | AS-01 | \`result\` | AS-01 |\n| 로그인 | ${as} | \`token\`, \`user.name\` | AS-03 |\n`;

test('tactical-api fails a UI field no endpoint of the same AS returns, tactical-ui owns an unknown AS, and either missing column skips', () => {
  const verdict = (api, ui) => found(checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: DESIGN, documents: { api, ui } }));
  assert.deepEqual(verdict(FIELD_API('`token`, `user.name`'), FIELD_UI()), []);
  assert.deepEqual(verdict(FIELD_API('`token`'), FIELD_UI()), [['UI_FIELD_NOT_IN_RESPONSE', '로그인 / AS-03', 'interface']]);
  assert.deepEqual(verdict(FIELD_API('`token`, `user.name`'), FIELD_UI('AS-09')), [['UI_FIELD_UNKNOWN_AS', '로그인 / AS-09', 'interface']]);
  assert.deepEqual(verdict(API(GOOD_ROWS), FIELD_UI()), [], 'legacy api.md without 응답 필드');
  assert.deepEqual(verdict(FIELD_API('`token`'), '| 화면 | 근거 |\n|---|---|\n| 로그인 | AS-03 |\n'), [], 'legacy ui-handoff.md without the field table');
});

const DELIVERY_DESIGN = `# 전술 설계\n\n<!-- tactical-design: context-components-v1 -->\n\n## BC calculator\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n|---|---|---|---|---|---|\n| AS-01 | Calculator.calculate(input: Calculation) → Result | BIZ-01 | AuthLookup.find(id) | 없음 — 읽기 | AuthLookup |\n\n| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 | 제공 컨텍스트 | 전달 방식 |\n|---|---|---|---|---|---|---|\n| AuthLookup | find(id: UserId) → User | calculator | AS-01 | 없으면 거절 | auth | 동기 조회 |\n`;
const DELIVERY_MAP = (token) => `# 컨텍스트 지도\n\n| Upstream | Downstream | 책임 | 전달 방식 | 상태 |\n|---|---|---|---|---|\n| auth (인증) | calculator (계산) | 사용자 확인 | ${token} | 확정 |\n`;

test('the context-map delivery rule is declared in TRACEABILITY_RULES and evaluated by checkTraceability', async () => {
  const { TRACEABILITY_RULES, checkTraceability } = await import('../.harness/src/workflow/traceability.mjs');
  const { readContextDesign } = await import('../.harness/src/workflow/domain-model-gate.mjs');
  const rule = TRACEABILITY_RULES.find((item) => item.id === 'context-map-delivery');
  assert.equal(rule?.code, 'CONTEXT_MAP_DELIVERY_MISMATCH');
  const found = [];
  checkTraceability({ contextMap: DELIVERY_MAP('미정'), contexts: readContextDesign(DELIVERY_DESIGN), fail: (code, message, owner, id) => found.push([code, id, owner]) }, ['context-map-delivery']);
  assert.deepEqual(found, [['CONTEXT_MAP_DELIVERY_MISMATCH', 'auth ↔ calculator', 'tactical-design']]);
});

test('a CONTEXT-MAP relation left 미정 or differing from the context contract fails tactical-design, and a map without the column is skipped', async (t) => {
  const { checkContextDelivery, readContextDesign, checkWorkspaceTacticalDesign } = await import('../.harness/src/workflow/domain-model-gate.mjs');
  const contexts = readContextDesign(DELIVERY_DESIGN);
  const codes = (map) => checkContextDelivery(map, contexts).map((error) => [error.code, error.id, error.owner_stage]);
  assert.deepEqual(codes(DELIVERY_MAP('동기 조회')), []);
  assert.deepEqual(codes(DELIVERY_MAP('미정')), [['CONTEXT_MAP_DELIVERY_MISMATCH', 'auth ↔ calculator', 'tactical-design']]);
  assert.deepEqual(codes(DELIVERY_MAP('비동기 이벤트')), [['CONTEXT_MAP_DELIVERY_MISMATCH', 'auth ↔ calculator', 'tactical-design']]);
  assert.deepEqual(codes('| Upstream | Downstream | 책임 |\n|---|---|---|\n| auth | calculator | 확인 |\n'), [], 'legacy map without 전달 방식');
  assert.deepEqual(checkContextDelivery(DELIVERY_MAP('미정'), readContextDesign(CONTEXT_DESIGN)), [], 'legacy interface table without 제공 컨텍스트');

  const root = await mkdtemp(join(tmpdir(), 'context-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DELIVERY_DESIGN);
  await writeFile(join(root, 'CONTEXT-MAP.md'), DELIVERY_MAP('미정'));
  const boundary = await checkWorkspaceTacticalDesign({ root, planSetId: 'set' });
  assert.ok(boundary.errors.some((error) => error.code === 'CONTEXT_MAP_DELIVERY_MISMATCH'), 'context-boundary finish');
  const { sectionErrors } = await import('../.harness/scripts/harness-check.mjs');
  const section = await sectionErrors({ root, section: 'context-boundary', planSetId: 'set' });
  assert.ok(!section.some((error) => error.code === 'CONTEXT_MAP_DELIVERY_MISMATCH'), 'a section self-check is per-document: cross-document rules run at stage finish');
  const freeze = await checkWorkspaceDesignFreeze({ root, planSetId: 'set', only: 'tactical-api' });
  assert.deepEqual(freeze.errors.filter((error) => error.code === 'CONTEXT_MAP_DELIVERY_MISMATCH').map((error) => error.owner_stage), ['tactical-design'], 'freeze check');
});

test('a to-ticket revision wait is outdated once interface completes again: the new approval starts to-ticket over', async (t) => {
  const flow = await consumerWorkflow(t, '커뮤니티 로그인을 구현한다');
  const { workspace, planSetId, treeGit, runStage, beginStage, approveDesign } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), SETUP);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const seeded = await state();
  for (const stage of TACTICAL_DESIGN_STAGES) seeded.stages[stage] = { status: 'completed', code: 'OK', result_ref: `runtime/executions/${stage}/result.json`, merged_duties: true };
  await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
  const spec = `docs/specs/${planSetId}`;
  await mkdir(join(workspace, spec), { recursive: true });
  await writeFile(join(workspace, spec, 'requirements.md'), REQUIREMENTS);
  await writeFile(join(workspace, spec, 'tactical-design.md'), CONTEXT_DESIGN);
  treeGit('add', 'docs'); treeGit('commit', '-qm', 'design fixtures');
  const impl = `docs/implementation/${planSetId}`;
  const files = { [`${impl}/technology.md`]: TECHNOLOGY, [`${impl}/api.md`]: API(GOOD_ROWS), [`${impl}/data.md`]: DATA_WITH_BINDING };
  await runStage('interface', { files, summary: '인터페이스' });
  await runStage('to-ticket', { status: 'action_required', code: 'SPEC_REVISION_REQUIRED', summary: '명세 충돌', expectCommit: false });
  const old = (await state()).stages['to-ticket'];
  assert.equal(old.status, 'waiting');
  assert.equal(designTargetBlocker((await state()).stages, 'interface').code, 'SPEC_REVISION_REQUIRED', 'a revision newer than the design still blocks');

  // As in the consumer: the design is revised and re-run while the old to-ticket wait stays recorded without a stale mark.
  const parked = await state();
  delete parked.stages['to-ticket'];
  parked.current_stage = 'interface';
  await writeFile(statePath, JSON.stringify(parked, null, 2) + '\n');
  await runStage('interface', { files: { [`${impl}/api.md`]: `${API(GOOD_ROWS)}\n` }, summary: '충돌 결정 반영', extraArgs: ['--user-revision', 'true', '--feedback', '충돌 결정을 반영해'] });
  const revised = await state();
  revised.stages['to-ticket'] = old;
  await writeFile(statePath, JSON.stringify(revised, null, 2) + '\n');
  assert.equal(revised.stages['to-ticket'].execution_id, old.execution_id);
  assert.equal(designTargetBlocker(revised.stages, 'interface'), null);
  await codexUserPrompt(workspace, '승인', { at: new Date(Date.now() + 5000).toISOString() });
  assert.equal(resolveReplyTarget(workspace, '승인', { intent: 'approve' }).stageId, 'to-ticket');

  const started = await beginStage('to-ticket', { extraArgs: await approveDesign(), approve: false });
  assert.notEqual(started.prepared.input.execution_id, old.execution_id);
  assert.equal(started.prepared.input.context.design_approval.execution_id, revised.stages.interface.execution_id);
  assert.doesNotMatch(JSON.stringify(started.prepared.input), /SPEC_REVISION_REQUIRED|명세 충돌/);
  assert.equal((await state()).stages['to-ticket'].design_approval.execution_id, revised.stages.interface.execution_id);
});

test('only a design result finished after the revision wait outdates it', () => {
  const at = (minute, extra) => ({ execution_id: `e-${minute}`, finished_at: `2026-12-01T00:${minute}:00.000Z`, ...extra });
  const waiting = at('20', { status: 'waiting', code: 'SPEC_REVISION_REQUIRED' });
  const design = (minute, extra = {}) => at(minute, { status: 'completed', code: 'OK', ...extra });
  const blocked = (source) => designTargetBlocker({ interface: source, 'to-ticket': waiting }, 'interface') !== null;
  assert.equal(blocked(design('10')), true);
  assert.equal(blocked(design('30')), false);
  assert.equal(blocked(design('30', { stale: { marked_at: '2026-12-01T00:40:00.000Z' } })), true);
  assert.equal(blocked(design('30', { status: 'waiting', code: 'USER_DECISION_REQUIRED' })), true);
  const step = (minute) => resumeStage('to-ticket', waiting, { stages: { interface: design(minute), 'to-ticket': waiting } }).decision;
  assert.match(step('30'), /stale_revision/);
  assert.doesNotMatch(step('10'), /stale_revision/);
});

test('technology status and area spelling are normalized; a missing decision still blocks', () => {
  const documents = { api: API(GOOD_ROWS), data: DATA };
  assert.deepEqual(check({ ...documents, technology: TECHNOLOGY.replaceAll('SETTLED', '확정') }), { ok: true, errors: [] });
  assert.deepEqual(found(check({ ...documents, technology: TECHNOLOGY.replace('SETTLED | node --test', 'SETTLED | ') })), [['TECHNOLOGY_COVERAGE_INCOMPLETE', 'unit-test-cli', 'interface']]);
});
