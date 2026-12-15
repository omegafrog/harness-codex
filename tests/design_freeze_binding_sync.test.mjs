import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkDesignFreeze, checkWorkspaceDesignFreeze, syncInfrastructureBindings, syncWorkspaceInfrastructureBindings } from '../.harness/src/workflow/design-freeze-gate.mjs';

const REQUIREMENTS = '# 요구사항 명세\n\n### BIZ-02 사용자 인증 (SD-02)\n\n- 업무 주체: 사용자: 가입한다\n- 업무 규칙:\n  - INV-03 이메일로 가입한다\n- 완료 조건:\n  - AC-03 가입에 성공한다\n\n## 3. 용어\n';
const SIG = 'save(user: User) → UserId';
const DESIGN = `# 전술 설계

<!-- tactical-design: context-components-v1 -->

## BC auth

| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |
|---|---|---|---|---|---|
| AS-02 | Auth.signup(input: Signup) → UserId | BIZ-02 | UserRepository.save(user) | T1: User — 저장 직전에 시작 | UserRepository |

| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 |
|---|---|---|---|---|
| UserRepository | \`${SIG}\` | auth 도메인 | AS-02 Auth.signup | 저장 실패를 \\| 반환한다 |
`;
const HEAD = '| 컨텍스트 | 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 | 인터페이스 경로 | 구현체 | 구현체 경로 | 기술·구현 선언 | 조립 위치 | 데이터 매핑 | 트랜잭션 공유 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
const TAIL = ' src/auth/domain/user-repository.ts | SqlUserRepository | src/auth/infra/sql.ts | PostgreSQL INSERT | src/server.ts의 wireAuth | User → users | AS-02의 T1 |';
const STORE = '# 데이터\n\n| 소유 컨텍스트 | 저장 상태 | 최소 값 | 근거 |\n|---|---|---|---|\n| 사용자 인증 | 사용자 | 이메일 | AS-02, INV-03 |\n';
const data = (cells, extra = '') => `${STORE}\n\`\`\`md\n## 인프라 바인딩\n| 컨텍스트 | 인터페이스 |\n|---|---|\n| auth | UserRepository |\n\`\`\`\n\n## 인프라 바인딩\n\n${HEAD}${cells}${extra}\n## 뒤\n\n| a | b |\n|---|---|\n| 1 | 2 |\n`;
const WRONG = '| auth |  UserRepository  | document-knowledge 절 참조 | - | 미정 |  abbreviated  |';
const contexts = [{ id: 'auth', interfaces: [{ 인터페이스: 'UserRepository', 시그니처: `\`${SIG}\``, '소유 위치': 'auth 도메인', '사용 메서드': 'AS-02 Auth.signup', '실패 계약': '저장 실패를 | 반환한다' }] }];
const GOOD = `| auth |  UserRepository  | \`${SIG}\` | auth 도메인 | AS-02 Auth.signup | 저장 실패를 \\| 반환한다 |`;

test('sync restores paraphrased cells, keeps other columns, pipes and the rest of the document', () => {
  const input = data(`${WRONG}${TAIL}\n`);
  const { text, filled } = syncInfrastructureBindings(input, contexts);
  assert.equal(text, data(`${GOOD}${TAIL}\n`));
  assert.deepEqual(filled.map(({ field }) => field), ['시그니처', '소유 위치', '사용 메서드', '실패 계약']);
  const again = syncInfrastructureBindings(text, contexts);
  assert.equal(again.text, text);
  assert.deepEqual(again.filled, []);
});

test('sync leaves backtick-only differences, undeclared rows, duplicates and fences untouched', () => {
  const ticks = data(`| auth | UserRepository | ${SIG} | auth 도메인 | AS-02 Auth.signup | 저장 실패를 \\| 반환한다 |${TAIL}\n`);
  assert.equal(syncInfrastructureBindings(ticks, contexts).text, ticks);
  const undeclared = data(`${WRONG}${TAIL}\n`.replace('UserRepository', 'Other'));
  assert.equal(syncInfrastructureBindings(undeclared, contexts).text, undeclared);
  const duplicate = data(`${WRONG}${TAIL}\n`, `${WRONG}${TAIL}\n`);
  assert.equal(syncInfrastructureBindings(duplicate, contexts).text, duplicate);
  assert.equal(syncInfrastructureBindings('# x\n\n```\n## 인프라 바인딩\n' + HEAD + `${WRONG}${TAIL}\n\`\`\`\n`, contexts).filled.length, 0);
});

const workspace = async (t, dataText) => {
  const root = await mkdtemp(join(tmpdir(), 'binding-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), DESIGN);
  await writeFile(join(root, 'docs/implementation/set/data.md'), dataText);
  return root;
};
const bindingCodes = (verdict) => verdict.errors.map((error) => error.code).filter((code) => code.startsWith('INFRASTRUCTURE_BINDING'));

test('the check path syncs the file before comparing, and the library check alone still reports the mismatch', async (t) => {
  const root = await workspace(t, data(`${WRONG}${TAIL}\n`));
  const file = join(root, 'docs/implementation/set/data.md');
  assert.deepEqual(bindingCodes(await checkWorkspaceDesignFreeze({ root, planSetId: 'set' })), ['INFRASTRUCTURE_BINDING_INCOMPLETE', 'INFRASTRUCTURE_BINDING_MISMATCH']);
  assert.deepEqual(bindingCodes(checkDesignFreeze({ requirements: REQUIREMENTS, tacticalDesign: DESIGN, documents: { data: await readFile(file, 'utf8') } })), ['INFRASTRUCTURE_BINDING_INCOMPLETE', 'INFRASTRUCTURE_BINDING_MISMATCH']);
  const verdict = await checkWorkspaceDesignFreeze({ root, planSetId: 'set', syncBindings: true });
  assert.deepEqual(bindingCodes(verdict), [], JSON.stringify(verdict.errors.filter((e) => e.code.startsWith('INFRA'))));
  assert.equal(verdict.synced_bindings.length, 4);
  assert.equal(await readFile(file, 'utf8'), data(`${GOOD}${TAIL}\n`));
  assert.deepEqual((await syncWorkspaceInfrastructureBindings({ root, planSetId: 'set' })).filled, []);
});

test('the standalone check script fills the cells and reports them; a draft is synced in place', async (t) => {
  const root = await workspace(t, data(`${WRONG}${TAIL}\n`));
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ workspace: root, plan_set_id: 'set' }));
  const script = fileURLToPath(new URL('../.harness/scripts/harness-design-freeze-check.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--workspace-root', root], { encoding: 'utf8' });
  assert.match(run.stderr + run.stdout, /Harness filled 4 data.md binding cell|worktree/i);
  if (/Harness filled/.test(run.stderr)) assert.equal(await readFile(join(root, 'docs/implementation/set/data.md'), 'utf8'), data(`${GOOD}${TAIL}\n`));
});
