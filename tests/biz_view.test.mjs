import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { writeBizView } from '../.harness/src/workflow/biz-view.mjs';
import { commitWorkflowDocuments } from '../.harness/src/workflow/stage-commit.mjs';

const run = promisify(execFile);
const REQUIREMENTS = `# 요구사항 명세

## 2. 업무

### BIZ-01 색인 준비 (SD-01)

- 완료 조건:
  - AC-01 [INV-07] 색인이 보인다 — 출처: answers.json a:1

### BIZ-02 근거 검색 (SD-02)

- 완료 조건:
  - AC-02 [EX-02] 근거가 보인다 — 출처: answers.json b:1

## 4. 이벤트
`;
const TACTICAL = `# 전술 설계

## BC knowledge

### Application Service

| AS | 메서드 | 업무 |
|---|---|---|
| AS-01 | prepare() | BIZ-01 |
| AS-02 | search() | AC-02 |

## BC runtime

### Application Service

- INV-07 을 지킨다
`;

async function fixture(body) {
  const root = await mkdtemp(join(tmpdir(), 'biz-view-'));
  try {
    const base = join(root, 'docs/specs/set');
    await mkdir(base, { recursive: true });
    await writeFile(join(base, 'requirements.md'), REQUIREMENTS);
    await writeFile(join(base, 'tactical-design.md'), TACTICAL);
    await body(root, base);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('each business gets its requirement text and the design rows citing it, deterministically', () => fixture(async (root, base) => {
  const first = writeBizView(root, 'set');
  assert.deepEqual(first.files, ['BIZ-01.md', 'BIZ-02.md', 'README.md'].map((name) => `docs/specs/set/biz/${name}`));
  const one = await readFile(join(base, 'biz/BIZ-01.md'), 'utf8');
  assert.match(one, /^> 생성 문서/);
  assert.match(one, /AC-01 \[INV-07\] 색인이 보인다\n/);
  assert.doesNotMatch(one, /출처|AS-02/);
  assert.match(one, /\[BC knowledge › Application Service\]\(\.\.\/tactical-design\.md#application-service\)/);
  assert.match(one, /\(\.\.\/tactical-design\.md#application-service-1\)/);
  assert.match(one, /- L9 \(BIZ-01\): AS-01 · prepare\(\) · BIZ-01/);
  assert.match(await readFile(join(base, 'biz/BIZ-02.md'), 'utf8'), /- L10 \(AC-02\): AS-02/);
  assert.match(await readFile(join(base, 'biz/README.md'), 'utf8'), /색인 준비 \| SD-01 \| knowledge/);
  writeBizView(root, 'set');
  assert.equal(await readFile(join(base, 'biz/BIZ-01.md'), 'utf8'), one);
  await writeFile(join(base, 'requirements.md'), REQUIREMENTS.replace(/### BIZ-02[\s\S]*(?=## 4)/, ''));
  assert.deepEqual(writeBizView(root, 'set').removed, ['docs/specs/set/biz/BIZ-02.md']);
  assert.equal(existsSync(join(base, 'biz/BIZ-02.md')), false);
}));

test('a page shows the scenario and the rules that requirements.json does not hold, and the design rows citing them', () => fixture(async (root, base) => {
  const rules = '- 업무 규칙:\n  - INV-07 색인은 하나다 — 출처: 사용자 결정\n  - INV-08 남은 색인은 지운다\n- 상태: fixed\n';
  await writeFile(join(base, 'requirements.md'), REQUIREMENTS.replace('- 완료 조건:\n  - AC-01', `- 정상 시나리오:\n  - SC-01 색인을 만든다\n${rules}- 완료 조건:\n  - AC-01`));
  await writeFile(join(base, 'requirements.json'), JSON.stringify({ schema_version: 1, plan_set_id: 'set', items: [{ id: 'BIZ-01', context: 'SD-01', actor: '회원', exceptions: ['EX-01 실패를 알린다'], completion: ['AC-01 [SC-01] 색인이 보인다'], passes: false }] }));
  writeBizView(root, 'set');
  const page = await readFile(join(base, 'biz/BIZ-01.md'), 'utf8');
  assert.match(page, /- 정상 시나리오:\n  - SC-01 색인을 만든다\n- 업무 규칙:\n  - INV-07 색인은 하나다\n  - INV-08 남은 색인은 지운다\n- 예외 시나리오:\n  - EX-01/);
  assert.match(page, /\(INV-07\): INV-07 을 지킨다/);
  assert.doesNotMatch(page, /상태: fixed|출처:/);
}));

test('a stage drops the committed picture beside its own diagram source, and no other', () => fixture(async (root, base) => {
  const git = async (...args) => (await run('git', args, { cwd: root })).stdout;
  await git('init', '-q');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 't');
  await mkdir(join(base, 'diagrams/events'), { recursive: true });
  for (const name of ['events/SD-01.events.puml', 'events/SD-01.events.svg', 'events/hand-drawn.svg', 'knowledge.class.puml', 'knowledge.class.svg']) await writeFile(join(base, 'diagrams', name), name);
  await git('add', '-A');
  await git('commit', '-q', '-m', 'init');
  const raw = join(root, 'raw.json');
  await writeFile(raw, JSON.stringify({ status: 'completed', result: { artifacts: [] } }));
  const left = async () => (await git('ls-files', 'docs/specs/set/diagrams')).trim().split('\n').map((path) => path.split('/').at(-1)).filter((name) => name.endsWith('.svg'));
  await commitWorkflowDocuments({ root, input: { skill: 'tactical-design', context: { plan_set_id: 'set' } }, rawPath: raw });
  assert.deepEqual(await left(), ['SD-01.events.svg', 'hand-drawn.svg']);
  await commitWorkflowDocuments({ root, input: { skill: 'requirements', context: { plan_set_id: 'set' } }, rawPath: raw });
  assert.deepEqual(await left(), ['hand-drawn.svg']);
}));

test('a completed tactical design commit includes the view', () => fixture(async (root) => {
  const git = async (...args) => (await run('git', args, { cwd: root })).stdout;
  await git('init', '-q');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 't');
  await git('commit', '-q', '--allow-empty', '-m', 'init');
  await git('add', 'docs/specs/set/requirements.md');
  await git('commit', '-q', '-m', 'requirements');
  const raw = join(root, 'raw.json');
  await writeFile(raw, JSON.stringify({ status: 'completed', result: { artifacts: [] } }));
  const sha = await commitWorkflowDocuments({ root, input: { skill: 'tactical-design', context: { plan_set_id: 'set' } }, rawPath: raw });
  const files = await git('show', '--name-only', '--format=', sha);
  for (const name of ['BIZ-01.md', 'BIZ-02.md', 'README.md']) assert.match(files, new RegExp(`docs/specs/set/biz/${name}`));
}));
