import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { consumerWorkflow, SETUP, sourceRoot } from './support/consumer-workflow.mjs';
import { seedTicketReviews } from './support/ticket-reviews.mjs';
import { bindNativeReviewer } from './support/native-reviewer.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

const REQUEST = '커뮤니티 게시글 작성 기능을 기존 전술 설계에 따라 구현한다';
const APPROVAL = '네, 검토한 ticket 계획 그대로 발행하세요';
const TECHNOLOGY = [
  '| 항목 | 판정 | 결정·근거 |', '|---|---|---|',
  '| runtime | SETTLED | Node.js 22.x |',
  '| language-build | SETTLED | JavaScript ESM, npm |',
  '| server-api | SETTLED | node:http, node src/server.mjs |',
  '| ui | NOT_APPLICABLE | 서버 전용 요청 |',
  '| storage | SETTLED | PostgreSQL 18 |',
  '| storage-access | SETTLED | pg 8 |',
  '| migration | SETTLED | psql로 버전 관리 SQL을 적용한다 |',
  '| transactions | SETTLED | pg PoolClient 단일 트랜잭션 |',
  '| outbound | NOT_APPLICABLE | 별도 외부 통신이 없다 |',
  '| unit-test-tool | SETTLED | node:test |',
  '| unit-test-cli | SETTLED | node --test |',
].join('\n');

const REQUIREMENTS = `# 요구사항 명세

- 상태: fixed

### BIZ-01 방문자 확인 (SD-01)
- INV-01: 방문자는 글을 쓸 수 없다
### BIZ-02 게시글 작성 (SD-02)
- INV-02: 본문은 1000자 이하다
- AC-01: 회원이 쓴 글이 목록에 보인다
`;
const TACTICAL_DESIGN = `# 전술 설계

## 4. Application Service

| AS | 이름 | 업무 |
|---|---|---|
| AS-01 | 방문자 확인 | BIZ-01 |
| AS-02 | 게시글 작성 | BIZ-02 |

## 6. 컨텍스트 경계

| 상류 BC | 하류 BC | 관계 패턴 | 코드 의존 | 경계 강제 | 데이터 소유·타입 경계 | 근거·출처 |
|---|---|---|---|---|---|---|
| 인증 | 커뮤니티 | Customer-Supplier | 상류 공개 API 의존 | import 검사 | 각자 자기 table만 접근 | CONTEXT-MAP.md |
`;
const TICKET = (title, bc, biz, rule, needs) => `---
status: planned
---
# ${title}

## 구현 목적

${title}을 구현한다.

## 대상

| 항목 | 내용 |
|---|---|
| 컨텍스트(BC) | ${bc} |
| 업무(BIZ) | ${biz} |

## 소유 규칙과 검증

| 요구 | 내용 | 강제 위치 | 검증 테스트(파일 — 테스트 이름) |
|---|---|---|---|
| ${rule} | 규칙 | 값 | test/${biz}.test.mjs — 규칙을 지킨다 |

## 컨텍스트 경계 (tactical-design 6절)

| 상대 컨텍스트 | 방향 | 허용 의존 | 데이터 소유 | 경계 강제 검사 |
|---|---|---|---|---|
| 인증 | 하류 | 공개 API | 각자 | test/boundary.test.mjs |

## 의존한 결정

- 기술(technology.md): node --test

## 의존성

${needs ? `선행 ticket: \`${needs}\`.` : '없음'}

## 완료 기준

- 위 표의 테스트가 통과한다.
`;
const E2E_SCENARIOS = (planSetId) => ({ schema_version: 1, plan_set_id: planSetId, environment: { profile_id: 'local', services: [] }, scenarios: [{ id: 'E2E-1', title: '회원이 글을 쓴다', requirement_ids: ['BIZ-01', 'BIZ-02', 'INV-01', 'INV-02', 'AC-01'], actor: '회원', preconditions: [], steps: [{ action: 'POST', target: '/posts' }], oracles: [{ id: 'O-1', kind: 'deterministic', check: 'GET /posts', expect: '글이 목록에 보인다' }], trials: 1, pass_rule: { invariants: 'all_trials', deterministic: 'all_trials' }, budget: { timeout_ms: 60000 } }], uncovered: [] });
const INDEX = `# Plan set

| ticket | 요약 | 컨텍스트·BIZ | 의존성 |
|---|---|---|---|
| [auth-visitor-check](auth-visitor-check.md) | 방문자 확인 | 인증·BIZ-01 | 없음 |
| [post-write](post-write.md) | 게시글 작성 | 커뮤니티·BIZ-02 | auth-visitor-check |
`;

async function prepareWorkflow(t) {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, planSetId, treeGit } = flow;
  await writeFile(join(workspace, '.harness/harness.yaml'), `${SETUP}`);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of TACTICAL_DESIGN_STAGES) state.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  state.current_stage = 'workflow-compose';
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  const documents = { [`docs/specs/${planSetId}/requirements.md`]: REQUIREMENTS, [`docs/specs/${planSetId}/tactical-design.md`]: TACTICAL_DESIGN };
  for (const [path, content] of Object.entries(documents)) { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), content); }
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tactical design fixture');
  return { ...flow, statePath };
}

test('tactical completion blocks an empty ticket set', async (t) => {
  const { workspace, planSetId } = await prepareWorkflow(t);
  const dir = join(workspace, 'docs/plans', planSetId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'plans.md'), '# Empty plan set\n');
  const { deriveTacticalOutcome } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  assert.equal((await deriveTacticalOutcome({ root: workspace, planSetId, session: '.io' })).reason, 'tickets_missing');
});

test('a tactical-code run without a commit finishes only for an already implemented ticket', async (t) => {
  const { workspace, planSetId, treeGit, beginStage, submitStage, finishStage, statePath } = await prepareWorkflow(t);
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of ['interface', 'to-ticket']) state.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  state.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: 'seeded-to-ticket' };
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  const plans = `docs/plans/${planSetId}`;
  await mkdir(join(workspace, plans), { recursive: true });
  for (const [name, content] of [['plans.md', INDEX.replace('| auth-visitor-check |\n', '| 없음 |\n')], ['auth-visitor-check.md', TICKET('방문자 확인', '인증', 'BIZ-01', 'INV-01')], ['post-write.md', TICKET('게시글 작성', '커뮤니티', 'BIZ-02', 'INV-02')]]) await writeFile(join(workspace, plans, name), content);
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets fixture');

  const first = await beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  await submitStage(first, { files: { 'src/auth.mjs': 'export const visitor = () => true;\n' }, commit_request: { message: 'implement auth-visitor-check', paths: ['src/auth.mjs'] } });
  assert.equal(JSON.parse(finishStage(first).stdout).status, 'completed');

  // A completed result without a commit, such as a copy of the previous ticket's result, is returned to the worker.
  const next = await beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
  await submitStage(next, {});
  const rejected = finishStage(next);
  assert.notEqual(rejected.status, 0, rejected.stdout);
  assert.match(rejected.stdout, /TICKET_NOT_COMMITTED[\s\S]*ticket post-write[\s\S]*nothing is committed/);

  // The same result is a legitimate duplicate run once another execution has committed the ticket.
  const writeJson = async (path, value) => { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), JSON.stringify(value)); };
  await writeJson(`.io/${planSetId}/tactical-code/earlier/input.json`, { execution_id: 'earlier', skill: 'tactical-code', context: { plan_set_id: planSetId, plan_id: 'post-write' } });
  await writeJson('.io/runtime/executions/earlier/result.json', { commit_sha: treeGit('rev-parse', 'HEAD').trim() });
  const current = JSON.parse(await readFile(statePath, 'utf8'));
  (current.stages['tactical-code'].attempts ||= []).push({ execution_id: 'earlier', status: 'completed', code: 'OK', result_ref: 'runtime/executions/earlier/result.json' });
  await writeFile(statePath, JSON.stringify(current, null, 2) + '\n');
  const accepted = finishStage(next);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).status, 'completed');
});

test('a blocked ticket hands a code gap back to a completed dependency ticket, which must commit, with a repeat limit', async (t) => {
  const { workspace, planSetId, treeGit, beginStage, submitStage, finishStage, statePath } = await prepareWorkflow(t);
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of ['interface', 'to-ticket']) state.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  state.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: 'seeded-to-ticket' };
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  const plans = `docs/plans/${planSetId}`;
  await mkdir(join(workspace, plans), { recursive: true });
  for (const [name, content] of [['plans.md', INDEX], ['auth-visitor-check.md', TICKET('방문자 확인', '인증', 'BIZ-01', 'INV-01') + '\nVisitorContract\n'], ['post-write.md', TICKET('게시글 작성', '커뮤니티', 'BIZ-02', 'INV-02', 'auth-visitor-check')]]) await writeFile(join(workspace, plans, name), content);
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets fixture');
  // Every version also changes the test that shows it, as a handed-back finding requires.
  const ownerChange = (version, ticket_progress = []) => ({ files: { 'src/auth.mjs': `export const visitor = () => ${version};\n`, 'test/auth.test.mjs': `test('v${version}', () => {});\n` }, commit_request: { message: `auth ${version}`, paths: ['src/auth.mjs', 'test/auth.test.mjs'] }, resultExtra: { ticket_progress } });
  const settled = [{ ticket: 'auth-visitor-check', item: 'gap:1', state: 'done', files: ['src/auth.mjs', 'test/auth.test.mjs'] }];
  const commitOwner = async (run, version, integrated = false) => {
    await submitStage(run, integrated ? { ...ownerChange(version, settled), files: {} } : ownerChange(version, settled));
    const done = finishStage(run);
    assert.equal(JSON.parse(done.stdout).status, 'completed', done.stdout);
  };
  await commitOwner(await beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] }), 1);
  // The runner records tracker completion after the ticket run; do the same here.
  const sync = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-tracker.mjs'), 'sync', '--root', workspace, '--ticket', `${plans}/auth-visitor-check.md`, '--status', 'completed'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(sync.status, 0, sync.stdout + sync.stderr);

  const handBack = (owner_ticket) => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 'contract missing', resultExtra: { owner_stage: 'tactical-code', owner_ticket, missing_contracts: ['VisitorContract'], dependency_gap: 'visitor contract is missing' } });
  const blockPostWrite = async () => {
    const run = await beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
    for (const [owner, why] of [['no-such-ticket', /names no ticket/], ['post-write', /blocked ticket itself/]]) {
      await submitStage(run, handBack(owner));
      const rejected = finishStage(run);
      assert.notEqual(rejected.status, 0, rejected.stdout);
      assert.match(rejected.stdout, why);
      assert.match(rejected.stdout, /this stage's own work: implement and verify it now/);
    }
    await submitStage(run, handBack('auth-visitor-check'));
    const blocked = finishStage(run);
    assert.equal(JSON.parse(blocked.stdout).status, 'blocked', blocked.stdout);
    return run.prepared.input.execution_id;
  };
  const reopen = (id, ...extra) => beginStage('tactical-code', { extraArgs: ['--reopen-for', id, ...extra] });

  for (const version of [2, 3]) {
    const rerun = await reopen(await blockPostWrite());
    const { context } = rerun.prepared.input;
    assert.equal(context.plan_id, 'auth-visitor-check');
    assert.deepEqual(context.plan_ids, ['auth-visitor-check'], 'a handed-back ticket runs as a batch of one, with an implementer');
    assert.equal(context.required_commit, 'auth-visitor-check');
    assert.deepEqual(context.handback_findings['auth-visitor-check'].map(({ id, text, settled }) => ({ id, text, settled })), [{ id: 'gap:1', text: 'visitor contract is missing', settled: undefined }]);
    const handoff = await readFile(context.ticket_handoffs['auth-visitor-check'], 'utf8');
    assert.match(handoff, /^# Ticket auth-visitor-check\n\n## Why this ticket came back[^]*?- gap:1: visitor contract is missing\n/);
    assert.doesNotMatch(handoff, /do not redo/);
    assert.equal(context.reopen.blocked_plan_id, 'post-write');
    await submitStage(rerun, {});
    const empty = finishStage(rerun);
    assert.notEqual(empty.status, 0, empty.stdout);
    assert.match(empty.stdout, /TICKET_NOT_COMMITTED/);
    assert.doesNotMatch(empty.stdout, /do not rewrite it/);
    if (version === 2) {
      await submitStage(rerun, ownerChange(version));
      const unreported = finishStage(rerun);
      assert.notEqual(unreported.status, 0, unreported.stdout);
      assert.match(unreported.stdout, /gap:1[^]*visitor contract is missing/, 'a commit alone does not settle the finding');
    }
    await commitOwner(rerun, version, version === 2);
  }
  const third = await blockPostWrite();
  await assert.rejects(async () => reopen(third), /handed back to tactical-code:auth-visitor-check 2 times/);
  const allowed = await reopen(third, '--allow-repeated-reopen', 'true');
  await commitOwner(allowed, 4);
  const last = await beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
  await submitStage(last, { files: { 'src/post.mjs': 'export const write = () => true;\n' }, commit_request: { message: 'post', paths: ['src/post.mjs'] } });
  assert.equal(JSON.parse(finishStage(last).stdout).status, 'completed');
  assert.deepEqual(Object.keys(JSON.parse(await readFile(statePath, 'utf8')).reopen_counts || {}), []);
});

test('a handback naming a prerequisite whose document changed afterwards dispatches the refresh ticket with the gap, not a reopen', async (t) => {
  const { workspace, planSetId, treeGit, beginStage, submitStage, finishStage, statePath } = await prepareWorkflow(t);
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of ['interface', 'to-ticket']) state.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/seeded-${stage}/result.json` };
  state.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: 'seeded-to-ticket' };
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  const plans = `docs/plans/${planSetId}`;
  await mkdir(join(workspace, plans), { recursive: true });
  const ticketDoc = (title, bc, biz, rule, needs) => TICKET(title, bc, biz, rule, needs);
  for (const [name, content] of [['plans.md', INDEX], ['auth-visitor-check.md', ticketDoc('방문자 확인', '인증', 'BIZ-01', 'INV-01') + '\nVisitor.isGuest\n'], ['post-write.md', ticketDoc('게시글 작성', '커뮤니티', 'BIZ-02', 'INV-02', 'auth-visitor-check')]]) await writeFile(join(workspace, plans, name), content);
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets fixture');
  const owner = await beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  // The code names isGuest without exporting it: the runner's name check passes, and the dependent still finds the gap.
  await submitStage(owner, { files: { 'src/auth.mjs': 'export const visitor = () => 1; // isGuest is not exported yet\n' }, commit_request: { message: 'auth 1', paths: ['src/auth.mjs'] } });
  assert.equal(JSON.parse(finishStage(owner).stdout).status, 'completed');
  const sync = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-tracker.mjs'), 'sync', '--root', workspace, '--ticket', `${plans}/auth-visitor-check.md`, '--status', 'completed'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(sync.status, 0, sync.stdout + sync.stderr);
  const blockedRun = await beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
  await submitStage(blockedRun, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 'contract missing', resultExtra: { owner_stage: 'tactical-code', owner_ticket: 'auth-visitor-check', dependency_gap: 'visitor() must also export isGuest', missing_contracts: ['Visitor.isGuest'] } });
  assert.equal(JSON.parse(finishStage(blockedRun).stdout).status, 'blocked');
  const blockedId = blockedRun.prepared.input.execution_id;
  // The owner's ticket document changes afterwards, so readiness reruns it update-forward.
  const ownerDoc = join(workspace, plans, 'auth-visitor-check.md');
  await writeFile(ownerDoc, (await readFile(ownerDoc, 'utf8')) + '\n계약을 추가한다.\n');
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'ticket v2');
  const next = await beginStage('tactical-code', { extraArgs: ['--reopen-for', blockedId, '--allow-repeated-reopen', 'true'] });
  const { context } = next.prepared.input;
  assert.equal(context.plan_id, 'auth-visitor-check');
  assert.equal(context.reopen, undefined, 'not a reopen');
  assert.ok(context.ticket_refresh?.['auth-visitor-check'], 'refresh context present');
  assert.deepEqual(context.plan_ids, ['auth-visitor-check'], 'a refresh runs as a batch of one, with an implementer');
  assert.match(await readFile(context.ticket_handoffs['auth-visitor-check'], 'utf8'), /document changed since[\s\S]*git diff/);
  assert.deepEqual(context.ticket_dependency_gaps, { 'auth-visitor-check': ['visitor() must also export isGuest'] });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(statePath, 'utf8')).reopen_counts || {}), []);
});

test('a requirements revision invalidates prior ticket commits and the revision marker persists across tickets', async (t) => {
  const { workspace, planSetId, treeGit } = await prepareWorkflow(t);
  const { implementedTickets, latestRequirementsRevision, ticketReadiness } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  const session = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8')).session_directory;
  const writeJson = async (path, value) => { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), JSON.stringify(value)); };
  const commit = (message) => { treeGit('commit', '--allow-empty', '-qm', message); return treeGit('rev-parse', 'HEAD').trim(); };
  const oldCommit = commit('old implementation');
  const code1Commit = commit('revised implementation ticket one');
  const code2Commit = commit('revised implementation ticket two');
  const revisionId = 'requirements-revision-1';
  await writeJson(`.io/${planSetId}/requirements-fix/${revisionId}/input.json`, { execution_id: revisionId, skill: 'requirements-fix', context: { user_revision: true } });
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.stages['tactical-code'], undefined, 'revision can precede the first implementation run');
  state.stages['requirements-fix'] = { execution_id: revisionId, status: 'completed', code: 'OK' };
  assert.equal(await latestRequirementsRevision({ root: workspace, state }), revisionId, 'the first ticket can inherit a requirements revision without an earlier code marker');
  const attempts = [
    { execution_id: 'code-old', plan_id: 'ticket-old-only', revision: null, sha: oldCommit },
    { execution_id: 'code-new-one', plan_id: 'ticket-one', revision: revisionId, sha: code1Commit },
    { execution_id: 'code-new-two', plan_id: 'ticket-two', revision: revisionId, sha: code2Commit },
  ];
  for (const item of attempts) {
    await writeJson(`.io/${planSetId}/tactical-code/${item.execution_id}/input.json`, { execution_id: item.execution_id, skill: 'tactical-code', context: { plan_set_id: planSetId, plan_id: item.plan_id, ...(item.revision ? { requirements_revision_id: item.revision } : {}) } });
    await writeJson(`.io/runtime/executions/${item.execution_id}/result.json`, { commit_sha: item.sha });
  }
  state.stages['tactical-code'] = { ...attempts.at(-1), execution_id: attempts.at(-1).execution_id, status: 'completed', code: 'OK', result_ref: `runtime/executions/${attempts.at(-1).execution_id}/result.json`, attempts: attempts.slice(0, -1).map((item) => ({ ...item, status: 'completed', code: 'OK', result_ref: `runtime/executions/${item.execution_id}/result.json` })) };
  await writeFile(statePath, JSON.stringify(state, null, 2));
  const planDirectory = join(workspace, 'docs/plans', planSetId);
  await mkdir(planDirectory, { recursive: true });
  for (const id of ['ticket-old-only', 'ticket-one', 'ticket-two']) await writeFile(join(planDirectory, `${id}.md`), `---\nstatus: completed\n---\n# ${id}\n`);
  await writeFile(join(planDirectory, 'plans.md'), '| ticket | summary | 의존성 |\n|---|---|---|\n| ticket-old-only | old | 없음 |\n| ticket-one | one | 없음 |\n| ticket-two | two | 없음 |\n');
  const implemented = await implementedTickets({ root: workspace, session, planSetId });
  assert.equal(implemented.has('ticket-one'), true);
  assert.equal(implemented.has('ticket-two'), true, 'later tickets carry the same revision marker after stale is cleared');
  assert.equal(implemented.has('ticket-old-only'), false, 'the pre-revision commit does not satisfy a revised ticket');
  const readiness = await ticketReadiness({ root: workspace, planSetId });
  assert.equal(readiness.find((ticket) => ticket.plan_id === 'ticket-old-only').status, 'planned', 'old local tracker completion is reset for readiness');
  assert.equal(readiness.find((ticket) => ticket.plan_id === 'ticket-two').status, 'completed');
  const { nextReadyTicketForRunner } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tickets-json.mjs')).href);
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), 'ticket-old-only', 'runner selects from tracker readiness without requirements.json or tickets.json');
  await writeFile(join(planDirectory, 'tickets.json'), JSON.stringify({ schema_version: 1, plan_set_id: planSetId, tickets: [
    { id: 'ticket-two', title: 'Two', biz_ids: ['BIZ-02'], depends_on: [], done_when: ['done'] },
    { id: 'ticket-old-only', title: 'Old', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['done'] },
  ] }));
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), 'ticket-old-only', 'tickets.json without requirements.json still respects completed tracker tickets');

  // An implementation commit completes a ticket although its BIZ does not pass, also when a dependent shares that BIZ.
  for (const id of ['ticket-two', 'ticket-ui']) await writeFile(join(planDirectory, `${id}.md`), `---\nstatus: planned\n---\n# ${id}\n`);
  await writeFile(join(planDirectory, 'tickets.json'), JSON.stringify({ schema_version: 1, plan_set_id: planSetId, tickets: [
    { id: 'ticket-two', title: 'Two', biz_ids: ['BIZ-02'], depends_on: [], done_when: ['done'] },
    { id: 'ticket-ui', title: 'UI', biz_ids: ['BIZ-02'], depends_on: ['ticket-two'], done_when: ['done'] },
    { id: 'ticket-old-only', title: 'Old', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['done'] },
  ] }));
  await writeJson(`docs/specs/${planSetId}/requirements.json`, { schema_version: 1, plan_set_id: planSetId, items: [{ id: 'BIZ-01', passes: false }, { id: 'BIZ-02', passes: false }] });
  const judged = new Map((await ticketReadiness({ root: workspace, planSetId })).map((ticket) => [ticket.plan_id, ticket]));
  assert.equal(judged.get('ticket-two').status, 'completed');
  assert.equal(judged.get('ticket-ui').ready, true);
  assert.equal(judged.get('ticket-old-only').status, 'planned', 'a commit older than the requirements revision does not count');
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), 'ticket-ui,ticket-old-only', 'independent ready tickets form one batch');
  const ticketsJson = join(planDirectory, 'tickets.json');
  const saved = await readFile(ticketsJson, 'utf8');
  await rm(ticketsJson);
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), 'ticket-old-only', 'a plan set without tickets.json keeps one ticket per run');
  await writeFile(ticketsJson, saved);
  delete state.stages['requirements-fix'];
  await writeFile(statePath, JSON.stringify(state, null, 2));
  const unrevised = await ticketReadiness({ root: workspace, planSetId });
  assert.equal(unrevised.find((ticket) => ticket.plan_id === 'ticket-old-only').status, 'completed', 'without a revision every implementation commit counts');
});

test('tactical-to-code runs the decisions, the ticket split, approved publication and the tickets in order, without any Spec', (t) => ticketFlow(t));
test('two independent ready tickets run as one tactical-code batch with ticket worktrees and one commit', (t) => ticketFlow(t, { batch: true }));

async function ticketFlow(t, { batch = false } = {}) {
  const flow = await prepareWorkflow(t);
  const { workspace, planSetId, treeGit, runStage, beginStage, submitStage, finishStage, invoke, statePath } = flow;
  const prepare = (...args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', ...args], { cwd: workspace, encoding: 'utf8' });
  const refused = (result, pattern) => { assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, pattern, result.stderr); return result; };
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));

  if (batch) {
    // The decision stages are not under test: record them done and commit their documents.
    const seeded = await state();
    seeded.stages.interface = { status: 'completed', code: 'OK', execution_id: 'seeded-interface', finished_at: new Date(0).toISOString(), result_ref: 'runtime/executions/seeded-interface/result.json' };
    await writeFile(statePath, JSON.stringify(seeded, null, 2) + '\n');
    const seededDir = join(dirname(statePath), '../executions/seeded-interface');
    await mkdir(seededDir, { recursive: true });
    await writeFile(join(seededDir, 'result.json'), '{"artifacts":[],"questions":[]}\n');
    const docs = join(workspace, 'docs/implementation', planSetId);
    await mkdir(docs, { recursive: true });
    for (const [name, content] of [['technology.md', TECHNOLOGY], ['api.md', '`POST /posts`\n'], ['data.md', '# data\n']]) await writeFile(join(docs, name), content);
    treeGit('add', 'docs');
    treeGit('commit', '-qm', 'decisions fixture');
  } else {
  assert.deepEqual(TACTICAL_IMPLEMENTATION_STAGES, ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'to-ticket', 'tactical-code']);
  // The order guard: no ticket stage before the decisions, and no later stage before its predecessor completed.
  refused(prepare('--stage-id', 'to-ticket'), /to-ticket cannot start before tactical-technology/);
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'post-write'), /tactical-code cannot start before tactical-technology/);

  const decisions = [['tactical-technology', 'technology.md', TECHNOLOGY], ['tactical-ui', null, '서버 전용 요청이라 UI는 없다.'], ['tactical-api', 'api.md', '`POST /posts`를 둔다.\n'], ['tactical-data', 'data.md', '`posts` table을 둔다.\n']];
  for (const [stage, name, content] of decisions) await runStage(stage, { files: name ? { [`docs/implementation/${planSetId}/${name}`]: content } : {}, summary: content, expectCommit: Boolean(name) });
  refused(prepare('--stage-id', 'tracker-publish', '--publication-approved', 'true', '--approval-answer', APPROVAL), /tracker-publish cannot start before to-ticket/);

  }
  const base = batch ? INDEX.replace('| auth-visitor-check |\n', '| 없음 |\n') : INDEX;
  const index = base + '| [e2e](e2e.md) | 최종 E2E | 인증·BIZ-01 | auth-visitor-check, post-write |\n';
  // to-ticket splits the settled design into tickets per context and business activity, reviewed by a fresh reviewer.
  const otherPlan = 'docs/specs/other-plan/tactical-design.md';
  await mkdir(join(workspace, otherPlan, '..'), { recursive: true });
  await writeFile(join(workspace, otherPlan), '# Separate plan\n');
  const ticketStage = await beginStage('to-ticket');
  const ticketId = ticketStage.prepared.input.execution_id;
  assert.equal(ticketStage.started.agent_profile, 'to_ticket');
  const references = ticketStage.prepared.input.input_refs;
  for (const path of [
    `docs/specs/${planSetId}/requirements.md`, `docs/specs/${planSetId}/tactical-design.md`,
    ...['technology', 'api', 'data'].map((name) => `docs/implementation/${planSetId}/${name}.md`),
  ]) assert.equal(references.filter((reference) => reference.base === 'workspace' && reference.path === path).length, 1, path);
  assert.ok(!references.some((reference) => reference.path === otherPlan || reference.kind === 'frontend_design_brief'));
  assert.match(treeGit('status', '--porcelain', '--untracked-files=all'), /\?\? docs\/specs\/other-plan\/tactical-design\.md/);
  await rm(join(workspace, otherPlan));
  const plans = join('docs/plans', planSetId);
  for (const [name, content] of [['plans.md', index], ['auth-visitor-check.md', TICKET('방문자 확인', '인증', 'BIZ-01', 'INV-01')], ['e2e.md', TICKET('최종 E2E', '인증', 'E2E', 'E2E-1', 'auth-visitor-check`, `post-write')], ['e2e-scenarios.json', JSON.stringify(E2E_SCENARIOS(planSetId))], ['post-write.md', TICKET('게시글 작성', '커뮤니티', 'BIZ-02', 'INV-02, AC-01', batch ? null : 'auth-visitor-check')], ['tickets.json', JSON.stringify({ schema_version: 1, plan_set_id: planSetId, tickets: [{ id: 'auth-visitor-check', title: '방문자 확인', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['방문자를 확인한다'], application_services: ['AS-01'] }, { id: 'post-write', title: '게시글 작성', biz_ids: ['BIZ-02'], depends_on: batch ? [] : ['auth-visitor-check'], done_when: ['게시글을 작성한다'], application_services: ['AS-02'] }, { id: 'e2e', title: '최종 E2E', biz_ids: ['BIZ-01'], depends_on: ['auth-visitor-check', 'post-write'], done_when: ['E2E 시나리오를 실행한다'], application_services: [] }] })]]) {
    await mkdir(join(workspace, plans), { recursive: true });
    await writeFile(join(workspace, plans, name), content);
  }
  const env = { HARNESS_WORKSPACE_ROOT: workspace, HARNESS_STAGE_EXECUTION_ID: ticketId };
  const planReview = await import(pathToFileURL(join(workspace, '.harness/src/workflow/plan-review.mjs')).href);
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const snapshot = await planReview.snapshotPlanSet({ root: workspace, planSetId });
    assert.deepEqual(snapshot.spec_paths, [], 'no Product or Architecture Spec is part of the review basis');
    assert.ok(snapshot.design_paths.includes(`docs/specs/${planSetId}/tactical-design.md`) && snapshot.design_paths.includes(`docs/implementation/${planSetId}/data.md`));
    assert.ok(Object.keys(snapshot.inputs).every((path) => !/product-spec|architecture-spec/.test(path)));
    await writeFile(join(workspace, plans, 'plans.md'), index.replace('| [post-write]', '\n| [post-write]'));
    // A blank line that splits the index table is form, not content: begin rejoins the table itself and goes on to the ticket reviews.
    await assert.rejects(planReview.updatePlanReview({ root: workspace, planSetId, action: 'begin' }), /needs a ticket review of every ticket first; no review round was used/);
    assert.ok(!(await readFile(join(workspace, plans, 'plans.md'), 'utf8')).includes('\n\n| [post-write]'), 'begin rejoined the split index table');
    await writeFile(join(workspace, plans, 'plans.md'), index);
    await seedTicketReviews(workspace, planSetId);
    const admission = await planReview.updatePlanReview({ root: workspace, planSetId, action: 'begin' });
    assert.equal(admission.round, 1, 'the rejected draft consumed no round');
    await bindNativeReviewer({ root: workspace, scope: `plan-${planSetId}`, attemptId: admission.attempt_id, executionId: ticketId, reviewerId: 'plan-reviewer', parentSessionId: 'plan-author' });
    assert.equal((await planReview.updatePlanReview({ root: workspace, planSetId, action: 'record', attemptId: admission.attempt_id, review: { schema_version: 1, attempt_id: admission.attempt_id, plan_set_id: planSetId }, requireNative: true })).status, 'pass');
  } finally { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; }
  await submitStage(ticketStage, { artifacts: [{ path: `${plans}/plans.md`, kind: 'plan_set_draft' }], summary: '두 ticket으로 나눴다' });
  const before = treeGit('rev-parse', 'HEAD').trim();
  const finished = JSON.parse(finishStage(ticketStage).stdout);
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  assert.notEqual(treeGit('rev-parse', 'HEAD').trim(), before);
  assert.deepEqual(treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), [`${plans}/auth-visitor-check.md`, `${plans}/e2e-scenarios.json`, `${plans}/e2e.md`, `${plans}/plans.md`, `${plans}/post-write.md`, `${plans}/tickets.json`], 'only the ticket documents are committed');
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '', 'the ticket documents are project-owned and visible to Git once committed');

  if (batch) {
    const publication = await import(pathToFileURL(join(workspace, '.harness/src/workflow/runner-publication.mjs')).href);
    await publication.recordPublicationApproval(workspace, { answer: APPROVAL });
    assert.equal((await publication.publishAfterApproval({ root: workspace, state: await state(), planSetId })).published, true);
    return batchRun(flow, plans);
  }

  // Publication needs the user's own reply to the reviewed plan set.
  refused(prepare('--stage-id', 'tracker-publish'), /Completed to-ticket and user publication approval are required/);
  refused(prepare('--stage-id', 'tracker-publish', '--publication-approved', 'true'), /Publication approval answer was not recorded/);
  refused(prepare('--stage-id', 'tracker-publish', '--publication-approved', 'true', '--approval-answer', APPROVAL), /Publication approval answer was not recorded/);
  await codexUserPrompt(workspace, APPROVAL, { at: new Date(Date.now() - 3600_000).toISOString() });
  refused(prepare('--stage-id', 'tracker-publish', '--publication-approved', 'true', '--approval-answer', APPROVAL), /Publication approval answer was not recorded/);
  assert.equal((await state()).stages['tracker-publish'], undefined, 'a refusal records nothing');
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'auth-visitor-check'), /tactical-code cannot start before tracker-publish/);
  await codexUserPrompt(workspace, APPROVAL);
  const publish = await beginStage('tracker-publish', { extraArgs: ['--publication-approved', 'true', '--approval-answer', APPROVAL] });
  assert.equal(publish.started.agent_profile, 'tracker_publisher');
  const { resolveAgentSandbox } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/stage-runtime.mjs')).href);
  assert.deepEqual(await resolveAgentSandbox({ root: workspace, input: { skill: 'tracker-publish' }, workflow: 'tactical-to-code', stage: 'tracker-publish' }), { profile: 'tracker_publisher', sandbox: 'danger-full-access' }, 'the publisher is the one stage with network and tracker access');
  const publishSchema = JSON.parse(await readFile(publish.started.schema_path, 'utf8')).properties.result;
  assert.ok(publishSchema.required.includes('published_issues'), 'created Issue URLs have their own result field, not file artifacts');
  await submitStage(publish, { summary: '계획을 발행했다' });
  assert.equal(JSON.parse(finishStage(publish).stdout).status, 'format_error', 'a publication result without published_issues is sent back to the stage');
  // The field is a list of {plan_id, url}: a malformed Issue URL is a format error, and with no GitHub tracker nothing was published.
  await submitStage(publish, { summary: '계획을 발행했다', resultExtra: { published_issues: [{ plan_id: '@parent', url: 'issue-83' }] } });
  assert.equal(JSON.parse(finishStage(publish).stdout).status, 'format_error');
  await submitStage(publish, { summary: '계획을 발행했다', resultExtra: { published_issues: [{ plan_id: '@parent', url: 'https://github.com/owner/repo/issues/83' }] } });
  const unpublished = finishStage(publish);
  assert.doesNotMatch(unpublished.stdout, /"status":"completed"/, 'a local-markdown publication has no Issue to report');
  assert.match(unpublished.stdout + unpublished.stderr, /published_issues must be empty when no GitHub tracker is configured/);
  await submitStage(publish, { summary: '계획을 발행했다', resultExtra: { published_issues: [] } });
  assert.equal(JSON.parse(finishStage(publish).stdout).status, 'completed');

  // tactical-code builds one ticket per run, after the tickets it depends on.
  refused(prepare('--stage-id', 'tactical-code'), /tactical-code needs --plan <ticket-id>/);
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'post-write'), /tactical-code post-write cannot start before its prerequisite ticket auth-visitor-check is completed; ready tickets: auth-visitor-check/);
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'missing'), /Plan missing is not part of plan set/);
  const context = () => JSON.parse(execFileSync(process.execPath, [join(workspace, '.harness/scripts/harness-context.mjs')], { cwd: workspace, encoding: 'utf8' }));
  assert.deepEqual(context().ready_tickets, [{ plan_id: 'auth-visitor-check', depends_on: [] }]);

  // The worker's sync is a runner_owned no-op; the runner marks the ticket completed at finish and commits the rewritten file.
  const implementTicket = async (begun, ticket, files, summary) => {
    const sync = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-tracker.mjs'), 'sync', '--root', workspace, '--ticket', `${plans}/${ticket}.md`, '--status', 'completed'], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: begun.prepared.input.execution_id } });
    assert.equal(sync.status, 0, sync.stderr || sync.stdout);
    assert.equal(JSON.parse(sync.stdout).reason, 'runner_owned', 'inside tactical-code the worker never syncs; the runner does');
    const paths = Object.keys(files);
    await submitStage(begun, { files, summary, commit_request: { message: `tactical-code: ${planSetId}/${ticket}`, paths }, resultExtra: { ticket_progress: [{ ticket, item: 'as:AS-01', state: 'done', files: Object.keys(files) }] } });
    const head = treeGit('rev-parse', 'HEAD').trim();
    const done = JSON.parse(finishStage(begun).stdout);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.notEqual(treeGit('rev-parse', 'HEAD').trim(), head);
    assert.equal(treeGit('log', '-1', '--format=%s').trim(), `tactical-code: ${planSetId}/${ticket}`, 'one commit per ticket');
    assert.deepEqual(treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), [...paths, `${plans}/${ticket}.md`].sort(), 'the runner commits the ticket file it marked completed');
  };
  const startTicket = async (ticket, extraArgs = ['--plan', ticket]) => {
    const begun = await beginStage('tactical-code', { extraArgs });
    assert.equal(begun.prepared.input.context.plan_id, ticket);
    assert.ok(begun.prepared.input.input_refs.some((reference) => reference.kind === 'ticket' && reference.path === `${plans}/${ticket}.md`), 'the stage reads the ticket file');
    return begun;
  };

  // A ticket that cannot proceed is blocked; the same ticket resumes with feedback and no --plan, and stays the one ticket in flight.
  const blockedRun = await startTicket('auth-visitor-check');
  assert.equal(JSON.parse(await readFile(blockedRun.started.schema_path, 'utf8')).properties.result.properties.published_issues, undefined, 'only tracker-publish reports published Issues');
  await submitStage(blockedRun, { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 'api.md가 인증 API를 정하지 않았다' });
  assert.equal(JSON.parse(finishStage(blockedRun).stdout).status, 'blocked');
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '', 'a blocked ticket commits nothing');
  const resumed = await startTicket('auth-visitor-check', ['--feedback', 'api.md를 보완했다']);
  assert.equal(resumed.prepared.input.context.plan_id, 'auth-visitor-check');
  await implementTicket(resumed, 'auth-visitor-check', { 'src/auth.mjs': 'export const visitor = (user) => user === null;\n', 'test/BIZ-01.test.mjs': "import assert from 'node:assert/strict';\nimport { visitor } from '../src/auth.mjs';\nassert.equal(visitor(null), true);\n" }, '방문자 확인 구현');
  assert.match(await readFile(join(workspace, plans, 'auth-visitor-check.md'), 'utf8'), /^---\nstatus: completed\n---/);
  refused(prepare('--stage-id', 'tactical-code', '--plan', 'auth-visitor-check'), /Ticket auth-visitor-check is already completed; ready tickets: post-write/);
  assert.deepEqual(context().ready_tickets, [{ plan_id: 'post-write', depends_on: ['auth-visitor-check'] }]);
  const gate = (...extra) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-workflow-complete.mjs'), '--root', workspace, '--workflow', 'tactical-to-code', '--worktree-id', flow.tree.worktree_id, '--base-ref', flow.tree.head, ...extra], { cwd: workspace, encoding: 'utf8' });
  // While a ticket is open the gate stays in progress, and a state file cannot claim the outcome.
  await writeFile(join(workspace, '.io/runtime/claim.json'), JSON.stringify({ required_outcome: { passed: true }, tests: { passed: true }, tracker_sync: { ticket_refs: [] } }));
  const early = gate('--state', 'runtime/claim.json');
  assert.notEqual(early.status, 0);
  const claimed = JSON.parse(early.stdout);
  assert.equal(claimed.state, 'in-progress');
  assert.equal(claimed.verdict.checks.find((check) => check.rule_id === 'required_outcome').reason, 'tickets_not_completed');
  assert.equal(claimed.verdict.checks.find((check) => check.rule_id === 'tracker_sync').details.tickets.length, 2);
  assert.deepEqual(claimed.ignored_state_keys, ['required_outcome', 'tests', 'tracker_sync'], 'a state file cannot claim the ticket or E2E outcome');
  await implementTicket(await startTicket('post-write'), 'post-write', { 'src/post.mjs': 'export const write = (text) => text.length <= 1000;\n', 'test/BIZ-02.test.mjs': "import assert from 'node:assert/strict';\nimport { write } from '../src/post.mjs';\nassert.equal(write('a'), true);\n" }, '게시글 작성 구현');
  assert.equal(context().ready_tickets, undefined, 'no ticket is left');

  // A blocked generic code-review overlay is outside tactical-to-code and cannot strand its authorized plan re-review.
  const currentStateText = await readFile(statePath, 'utf8');
  const current = JSON.parse(currentStateText);
  current.current_stage = 'code-review';
  const reviewExecution = 'code-review-overlay';
  const reviewResultRef = `runtime/executions/${reviewExecution}/result.json`;
  const { writeExecutionInput } = await import('../.harness/src/workflow/execution-input.mjs');
  await writeExecutionInput(workspace, { execution_id: reviewExecution, skill: 'code-review', context: { stage_id: 'code-review', plan_set_id: planSetId } }, planSetId);
  await mkdir(join(workspace, '.io/runtime/executions', reviewExecution), { recursive: true });
  const reviewResultPath = join(workspace, '.io', reviewResultRef);
  await writeFile(reviewResultPath, JSON.stringify({ summary: 'A different missing input blocks review.' }));
  current.stages['code-review'] = { status: 'blocked', code: 'INPUT_MISSING', execution_id: reviewExecution, result_ref: reviewResultRef };
  await writeFile(statePath, JSON.stringify(current, null, 2) + '\n');
  refused(prepare('--stage-id', 'to-ticket', '--user-revision', 'true', '--feedback', 'Run a fresh independent completion review; preserve the published plan set.'), /Previous stage has no usable result: code-review is blocked\/INPUT_MISSING/);
  await writeFile(reviewResultPath, JSON.stringify({ summary: `The required Architecture Spec is missing at docs/specs/${planSetId}/architecture-spec.md.` }));
  const reviewRecovery = JSON.parse(prepare('--stage-id', 'to-ticket', '--user-revision', 'true', '--feedback', 'Run a fresh independent completion review; preserve the published plan set.').stdout);
  assert.equal(reviewRecovery.input.context.user_revision, true);
  assert.deepEqual(reviewRecovery.input.context.out_of_workflow_stage, { stage_id: 'code-review', execution_id: reviewExecution, result_ref: reviewResultRef, reason: 'out_of_workflow_review_stage' });
  await writeFile(statePath, currentStateText);

  // The final gate reads the tracker and the recorded runs; the review of the published plan set stays current.
  const completion = JSON.parse(gate().stdout);
  assert.equal(completion.state, 'completed', JSON.stringify(completion.verdict));
  assert.equal(completion.completion_kind, 'tickets_implemented');
  assert.equal(completion.verdict.checks.find((check) => check.rule_id === 'tests'), undefined);

  const profileId = 'post-flow-e2e';
  const manifestPath = '.harness/agents/execution.json';
  const fixtureCommand = [process.execPath, '-e', "require('node:assert/strict').ok(true)"];
  const manifest = JSON.stringify({ schema_version: 1, profiles: { [profileId]: { purpose: 'e2e', command: fixtureCommand,
    required_env: [], prepare: [], verify_config: [fixtureCommand], dependencies: [], config_inputs: ['src/post.mjs'],
    timeout_ms: 5000, readiness_timeout_ms: 5000, poll_interval_ms: 100 } } });
  await writeFile(join(workspace, manifestPath), manifest);
  treeGit('add', '-f', manifestPath);
  treeGit('commit', '-qm', 'e2e profile fixture');
  const head = treeGit('rev-parse', 'HEAD').trim();
  const e2eAnswer = '이 커밋의 게시글 E2E 실행을 승인합니다';
  await codexUserPrompt(workspace, e2eAnswer);
  const requestRef = 'runtime/e2e/requests/post-flow.json';
  const request = { target_commit: head, profile_id: profileId, timeout_ms: 5000, scenarios: ['E2E-01'],
    approval_answer: e2eAnswer, manifest_sha256: createHash('sha256').update(manifest).digest('hex') };
  await mkdir(join(workspace, '.io', requestRef, '..'), { recursive: true });
  await writeFile(join(workspace, '.io', requestRef), JSON.stringify(request));
  const tests = (result) => result.verdict.checks.find((check) => check.rule_id === 'tests');
  const pending = gate('--state', 'runtime/claim.json', '--final-workflow');
  assert.equal(pending.status, 1, pending.stdout);
  assert.equal(tests(JSON.parse(pending.stdout)).reason, 'approved_e2e_incomplete');

  const preparedE2e = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', 'e2e-test', '--e2e-request', requestRef]);
  const e2eBase = ['--root', workspace, '--worktree-ref', flow.tree.worktree_ref, '--execution-id', preparedE2e.input.execution_id];
  const startedE2e = invoke(workspace, 'harness-native-stage.mjs', ['start', ...e2eBase]);
  invoke(workspace, 'harness-native-stage.mjs', ['bind', ...e2eBase, '--agent-id', 'e2e-runner']);
  const run = invoke(workspace, 'harness-exec.mjs', ['--root', workspace, '--profile', profileId]);
  const receiptRef = run.evidence_path.slice(join(workspace, '.io').length + 1);
  const cleanupRef = 'runtime/e2e/post-flow-run/cleanup.json';
  await mkdir(join(workspace, '.io', cleanupRef, '..'), { recursive: true });
  await writeFile(join(workspace, '.io', cleanupRef), JSON.stringify({ status: 'passed' }));
  assert.equal(tests(JSON.parse(gate().stdout)).reason, 'approved_e2e_incomplete', 'the raw execution receipt cannot replace its accepted stage result');
  await submitStage({ stage: 'e2e-test', started: startedE2e }, { resultExtra: { artifacts: [
    { base: 'session', path: receiptRef, kind: 'e2e_receipt' },
    { base: 'session', path: cleanupRef, kind: 'e2e_cleanup' },
  ] } });
  assert.equal(JSON.parse(finishStage({ base: e2eBase }).stdout).status, 'completed');
  const verified = JSON.parse(gate('--final-workflow').stdout);
  assert.equal(verified.state, 'completed', JSON.stringify(verified.verdict));
  assert.equal(tests(verified).reason, 'approved_e2e_use_cases_unreported', 'a run that reports no use cases passes with unverified coverage');
  assert.equal(tests(verified).status, 'unverified');
  assert.deepEqual(tests(verified).details.use_case_coverage.uncovered, ['E2E-01']);
  assert.equal(tests(verified).details.receipt, receiptRef);
  const newerRequest = join(workspace, '.io/runtime/e2e/requests/followup.json');
  await writeFile(newerRequest, JSON.stringify({ ...request, scenarios: ['E2E-02'] }));
  assert.equal(tests(JSON.parse(gate().stdout)).reason, 'approved_e2e_incomplete');
  await rm(newerRequest);

  const testedFile = join(workspace, 'src/post.mjs');
  const testedContent = await readFile(testedFile);
  await writeFile(testedFile, 'export const write = () => false;');
  assert.equal(tests(JSON.parse(gate().stdout)).reason, 'e2e_receipt_config_changed');
  await writeFile(testedFile, testedContent);
  await writeFile(join(workspace, 'src/auth.mjs'), 'export const visitor = () => false;');
  assert.equal(tests(JSON.parse(gate().stdout)).reason, 'e2e_receipt_stale');
  treeGit('restore', 'src/auth.mjs');
  await writeFile(join(workspace, '.io', cleanupRef), '{}');
  assert.equal(tests(JSON.parse(gate().stdout)).reason, 'approved_e2e_evidence_invalid');
  await writeFile(join(workspace, '.io', cleanupRef), JSON.stringify({ status: 'passed' }));

  // A run that reports the use cases it exercised is compared with the approved scope: an approved use case it did not run
  // is named and blocks completion; covering every approved use case passes.
  const approvedRun = async (name, scenarios, reported) => {
    const source = JSON.parse(manifest);
    source.profiles[profileId].command = [process.execPath, '-e', `require('node:fs').appendFileSync(process.env.HARNESS_E2E_USE_CASES_FILE, ${JSON.stringify(reported.map((id) => `${id}\n`).join(''))})`];
    const text = JSON.stringify(source);
    await writeFile(join(workspace, manifestPath), text);
    treeGit('add', '-f', manifestPath);
    treeGit('commit', '-qm', `e2e profile reports ${reported.join(',')}`);
    const answer = `${name} E2E 실행을 승인합니다`;
    await codexUserPrompt(workspace, answer);
    const ref = `runtime/e2e/requests/${name}.json`;
    await writeFile(join(workspace, '.io', ref), JSON.stringify({ target_commit: treeGit('rev-parse', 'HEAD').trim(), profile_id: profileId, timeout_ms: 5000, scenarios, approval_answer: answer, manifest_sha256: createHash('sha256').update(text).digest('hex') }));
    const prepared = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', 'e2e-test', '--e2e-request', ref]);
    const base = ['--root', workspace, '--worktree-ref', flow.tree.worktree_ref, '--execution-id', prepared.input.execution_id];
    const started = invoke(workspace, 'harness-native-stage.mjs', ['start', ...base]);
    invoke(workspace, 'harness-native-stage.mjs', ['bind', ...base, '--agent-id', `${name}-runner`]);
    const executed = invoke(workspace, 'harness-exec.mjs', ['--root', workspace, '--profile', profileId]);
    const cleanup = `runtime/e2e/${name}-run/cleanup.json`;
    await mkdir(join(workspace, '.io', cleanup, '..'), { recursive: true });
    await writeFile(join(workspace, '.io', cleanup), JSON.stringify({ status: 'passed' }));
    await submitStage({ stage: 'e2e-test', started }, { resultExtra: { artifacts: [
      { base: 'session', path: executed.evidence_path.slice(join(workspace, '.io').length + 1), kind: 'e2e_receipt' },
      { base: 'session', path: cleanup, kind: 'e2e_cleanup' },
    ] } });
    assert.equal(JSON.parse(finishStage({ base }).stdout).status, 'completed');
  };
  await approvedRun('partial', ['E2E-01', 'E2E-02'], ['E2E-01', 'E2E-01']);
  const uncovered = gate('--final-workflow');
  assert.equal(uncovered.status, 1, uncovered.stdout);
  assert.equal(tests(JSON.parse(uncovered.stdout)).reason, 'approved_e2e_use_cases_uncovered');
  assert.deepEqual(tests(JSON.parse(uncovered.stdout)).details.use_case_coverage, { status: 'uncovered', approved_source: 'scenarios', approved: ['E2E-01', 'E2E-02'], exercised: ['E2E-01'], uncovered: ['E2E-02'], outside_approved: [] });
  assert.match(tests(JSON.parse(uncovered.stdout)).details.next, /E2E-02/);
  await approvedRun('complete', ['E2E-01', 'E2E-02'], ['E2E-01', 'E2E-02']);
  const covered = JSON.parse(gate('--final-workflow').stdout);
  assert.equal(covered.state, 'completed', JSON.stringify(covered.verdict));
  assert.equal(tests(covered).reason, 'approved_e2e_passed');
  assert.equal(tests(covered).details.use_case_coverage.status, 'covered');

  // The published plan set stays tied to the design it was reviewed against: a changed decision makes the gate wait again.
  const api = join(workspace, 'docs/implementation', planSetId, 'api.md');
  const settledApi = await readFile(api, 'utf8');
  await writeFile(api, `${settledApi}\n\`GET /posts\`도 둔다.\n`);
  const stale = JSON.parse(gate().stdout);
  assert.equal(stale.state, 'in-progress');
  assert.match(stale.verdict.checks.find((check) => check.rule_id === 'plan_review').reason, /stale/i);
  await writeFile(api, settledApi);

  // Nothing of the flow needed a Spec, and Git sees the project's documents and code but no Harness file.
  for (const spec of ['product-spec.md', 'architecture-spec.md']) assert.equal(await readFile(join(workspace, 'docs/specs', planSetId, spec), 'utf8').catch(() => null), null);
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '');
  assert.match(execFileSync('git', ['-C', workspace, 'check-ignore', '-v', '.harness/internal-skills/tactical-code/GUIDE.md', '.harness/src/workflow/tactical-tickets.mjs', '.io/runtime/orchestrator/state.json'], { encoding: 'utf8' }), /exclude/);
}

// What the previous release installed: the tactical flow without ticket stages, and the plan-and-publish workflow that asked for a Spec review.
const PREVIOUS_TACTICAL_TO_CODE = `schema_version: 1
id: tactical-to-code
orchestrator: orchestrator
roles: [tactical_designer, tactical_implementation_agent]
skills: [orchestrator, tactical-technology, tactical-ui, tactical-api, tactical-data, tactical-code]
hooks:
  before_dispatch: [dependency, resource_conflict, workspace, permission_preflight]
  before_handoff: [checkpoint_completeness, evidence_flush]
  before_complete: [required_outcome, tests, evidence]
  after_merge: []
stages:
  - id: tactical-technology
    role: tactical_designer
    skill: tactical-technology
    model_tier: low_performance
    needs: []
  - id: tactical-code
    role: tactical_implementation_agent
    skill: tactical-code
    model_tier: implementation
    needs: [tactical-technology]
`;
const PREVIOUS_TO_TICKET = `schema_version: 1
id: to-ticket
orchestrator: orchestrator
roles: [to_ticket, tracker_publisher, pr_author]
skills: [orchestrator, worktree-create, to-ticket, plan-review, tracker-publish, gh-open-pr]
hooks:
  before_dispatch: [dependency, resource_conflict, workspace, permission_preflight, spec_reviews]
  before_handoff: [checkpoint_completeness]
  before_complete: [tracker_sync, plans_index, plan_review]
  after_merge: []
stages:
  - id: to-ticket
    role: to_ticket
    skill: to-ticket
    needs: []
  - id: tracker-publish
    role: tracker_publisher
    skill: tracker-publish
    needs: [to-ticket]
  - id: plan-pr
    role: pr_author
    skill: gh-open-pr
    needs: [tracker-publish]
`;

test('an update from the previous release brings the ticket stages and keeps project-owned documents visible while Harness files stay ignored', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-ticket-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const sha = (content) => createHash('sha256').update(content).digest('hex');
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'app.txt'), 'original\n');
  git('add', 'app.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  const lockPath = join(root, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  const ticketGuide = '.harness/internal-skills/to-ticket/GUIDE.md';
  for (const [path, content] of [['.harness/workflows/tactical-to-code.yaml', PREVIOUS_TACTICAL_TO_CODE], ['.harness/workflows/to-ticket.yaml', PREVIOUS_TO_TICKET], [ticketGuide, '# Previous authoring instructions\n']]) {
    await writeFile(join(root, path), content);
    lock.files[path].installed_sha256 = sha(content);
    lock.files[path].upstream_sha256 = sha(content);
  }
  await writeFile(lockPath, JSON.stringify(lock));
  const documents = { 'docs/specs/old/tactical-design.md': '# project design\n', 'docs/plans/old/plans.md': '# project plans\n', '.harness/agents/EXEC.md': 'project execution notes\n' };
  for (const [path, content] of Object.entries(documents)) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), content); }
  await writeFile(join(root, 'app.txt'), 'application edit\n');

  await updateProject({ sourceRoot, targetRoot: root });
  assert.match(await readFile(join(root, ticketGuide), 'utf8'), /exact design paths in `input_refs`/);
  for (const name of ['tactical-to-code', 'to-ticket']) assert.equal(await readFile(join(root, `.harness/workflows/${name}.yaml`), 'utf8'), await readFile(join(sourceRoot, `.harness/workflows/${name}.yaml`), 'utf8'), `${name} is replaced by the new release`);
  const installed = await import(pathToFileURL(join(root, '.harness/src/workflow/loader.mjs')).href);
  assert.deepEqual((await installed.loadNamedWorkflow('tactical-to-code', { root })).stages.map(({ id }) => id), TACTICAL_IMPLEMENTATION_STAGES);
  assert.ok(!Object.values((await installed.loadNamedWorkflow('to-ticket', { root })).hooks).flat().includes('spec_reviews'));
  const errors = (await runDoctor({ root, sourceRoot })).diagnostics.filter(({ severity, code }) => severity === 'error' && ['execution_asset_missing', 'workflow_invalid', 'tracker_publisher_stage_missing', 'tracker_publisher_sandbox', 'dangerous_sandbox_scope'].includes(code));
  assert.deepEqual(errors, []);
  const status = git('status', '--short', '--untracked-files=all');
  assert.match(status, /^ M app\.txt$/m);
  for (const path of Object.keys(documents)) assert.match(status, new RegExp(`\\?\\? ${path.replaceAll('.', '\\.')}`), `${path} stays visible`);
  assert.doesNotMatch(status, /\.codex\/|\.harness\/(?!agents\/)|\.agents\/|\.claude\/|\.io\//);
  assert.match(git('check-ignore', '-v', ticketGuide, '.harness/src/workflow/plan-review.mjs'), /info\/exclude/);
  for (const [path, content] of Object.entries(documents)) assert.equal(await readFile(join(root, path), 'utf8'), content, `${path} is untouched`);
});

async function batchRun({ workspace, planSetId, treeGit, beginStage, submitStage, finishStage }, plans) {
  const load = (path) => import(pathToFileURL(join(workspace, path)).href);
  const { nextReadyTicketForRunner } = await load('.harness/src/workflow/tickets-json.mjs');
  const ids = ['auth-visitor-check', 'post-write'];
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), ids.join(','));
  await writeFile(join(workspace, 'user-notes.txt'), 'uncommitted user work\n');
  const begun = await beginStage('tactical-code', { extraArgs: ['--plan', ids.join(',')] });
  const { context, input_refs, execution_id } = begun.prepared.input;
  assert.equal(context.plan_id, ids[0]);
  assert.deepEqual(context.plan_ids, ids);
  const config = await readFile(join(workspace, '.harness/harness.yaml'), 'utf8');
  const tierValue = (key) => config.match(new RegExp(`^ +${key}: *["']?([^"'\\n]+)`, 'm'))?.[1];
  assert.deepEqual([begun.started.binding.model_tier, begun.started.binding.model], ['high_performance', tierValue('high_performance_model')], 'the batch worker coordinates on the high_performance tier');
  assert.deepEqual([context.ticket_implementer_binding?.model, context.ticket_implementer_binding?.reasoning_effort], [tierValue('implementation_model'), tierValue('implementation_reasoning_effort')], 'ticket sub-agents write code on the implementation tier');
  assert.deepEqual(input_refs.filter((ref) => ref.kind === 'ticket').map((ref) => ref.path), ids.map((id) => `${plans}/${id}.md`));
  assert.ok(JSON.parse(await readFile(begun.started.schema_path, 'utf8')).properties.result.required.includes('completed_plan_ids'));
  const [first] = ids.map((id) => context.ticket_worktrees[id]);
  await mkdir(join(first, 'src'), { recursive: true });
  await writeFile(join(first, 'src/auth.mjs'), 'export const visitor = () => true;\n');
  // A second launch while this execution runs is refused and leaves its worktrees and their work alone.
  const losing = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'launch', '--stage-id', 'tactical-code', '--plan', ids.join(',')], { cwd: workspace, encoding: 'utf8' });
  assert.notEqual(losing.status, 0, losing.stdout);
  assert.equal(await readFile(join(first, 'src/auth.mjs'), 'utf8'), 'export const visitor = () => true;\n');
  for (const id of ids) assert.ok((await stat(join(context.ticket_worktrees[id], '.git'))).isFile(), id);
  const integrated = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-ticket-integrate.mjs'), '--root', workspace, '--worktree', first], { cwd: workspace, encoding: 'utf8' });
  assert.equal(integrated.status, 0, integrated.stderr || integrated.stdout);
  // Tracker sync is left out: in local-markdown mode it edits the ticket document, which the ownership gate rejects (also for a single ticket).
  const commit_request = { message: `tactical-code: ${planSetId}/${ids[0]}`, paths: ['src/auth.mjs'] };
  await submitStage(begun, { summary: 'one of two', commit_request });
  assert.equal(JSON.parse(finishStage(begun).stdout).status, 'format_error', 'a batch result names its completed tickets');
  // The execution ends non-completed after integrating; the resumed one gets that ticket's changes back in its worktree,
  // so the workspace holds no half-done ticket code, and integrates them again.
  await submitStage(begun, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', summary: 'waiting after integration', resultExtra: { completed_plan_ids: [], dependency_gap: 'the external test database is unavailable' } });
  assert.equal(JSON.parse(finishStage(begun).stdout).status, 'blocked');
  const resumed = await beginStage('tactical-code', { extraArgs: ['--feedback', 'resolved'] });
  assert.deepEqual(resumed.prepared.input.context.plan_ids, ids);
  assert.deepEqual(resumed.prepared.input.context.carried_changes, { [ids[0]]: ['src/auth.mjs'] });
  assert.equal(existsSync(join(workspace, 'src/auth.mjs')), false);
  const again = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-ticket-integrate.mjs'), '--root', workspace, '--worktree', resumed.prepared.input.context.ticket_worktrees[ids[0]]], { cwd: workspace, encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr || again.stdout);
  await submitStage(resumed, { summary: 'one of two', commit_request, resultExtra: { completed_plan_ids: [ids[0]], ticket_progress: [{ ticket: ids[0], item: 'as:AS-01', state: 'done', files: ['src/auth.mjs'] }], deferred_tickets: [{ ticket: ids[1], dependency_gap: 'the external test database is unavailable' }] } });
  const done = JSON.parse(finishStage(resumed).stdout);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  const session = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8')).session_directory;
  const { implementedTickets } = await load('.harness/src/workflow/tactical-tickets.mjs');
  assert.deepEqual([...(await implementedTickets({ root: workspace, session, planSetId })).keys()], [ids[0]]);
  assert.equal(treeGit('worktree', 'list').includes('ticket-worktrees'), false);
  assert.equal(await readFile(join(workspace, 'user-notes.txt'), 'utf8'), 'uncommitted user work\n');
  const later = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-tracker.mjs'), 'sync', '--root', workspace, '--ticket', `${plans}/${ids[0]}.md`, '--status', 'completed'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(later.status, 0, later.stderr || later.stdout);
  assert.equal(nextReadyTicketForRunner(workspace, planSetId), ids[1], 'the left-out ticket is taken by a later run');
}

test('a ticket document changed after implementation is rerun update-forward before its dependents, and refreshed by the rerun', async (t) => {
  const { workspace, planSetId, treeGit } = await prepareWorkflow(t);
  const { ticketReadiness, ticketDocHash } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  const writeJson = async (path, value) => { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), JSON.stringify(value)); };
  const planDirectory = join(workspace, 'docs/plans', planSetId);
  await mkdir(planDirectory, { recursive: true });
  const doc = (id, body) => writeFile(join(planDirectory, `${id}.md`), `---\nstatus: completed\n---\n# ${id}\n${body}\n`);
  await doc('ticket-one', 'v1');
  await doc('ticket-two', 'v1');
  await writeFile(join(planDirectory, 'plans.md'), '| ticket | summary | 의존성 |\n|---|---|---|\n| ticket-one | one | 없음 |\n| ticket-two | two | ticket-one |\n');
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets v1');
  const code1 = treeGit('rev-parse', 'HEAD').trim();
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const attempts = [];
  const record = async (executionId, planId, sha, hashed) => {
    const hash = await ticketDocHash(workspace, planSetId, planId);
    await writeJson(`.io/${planSetId}/tactical-code/${executionId}/input.json`, { execution_id: executionId, skill: 'tactical-code', context: { plan_set_id: planSetId, plan_id: planId, ...(hashed ? { ticket_doc_hashes: { [planId]: hash } } : {}) } });
    await writeJson(`.io/runtime/executions/${executionId}/result.json`, sha ? { commit_sha: sha } : {});
    attempts.push({ execution_id: executionId, status: 'completed', code: 'OK', result_ref: `runtime/executions/${executionId}/result.json` });
    state.stages['tactical-code'] = { ...attempts.at(-1), attempts: attempts.slice(0, -1) };
    await writeFile(statePath, JSON.stringify(state, null, 2));
  };
  const ready = async () => Object.fromEntries((await ticketReadiness({ root: workspace, planSetId })).map((ticket) => [ticket.plan_id, ticket]));
  await record('code-one', 'ticket-one', code1, true);
  await record('code-two', 'ticket-two', code1, true);
  let tickets = await ready();
  assert.equal(tickets['ticket-one'].status, 'completed', 'an unchanged document stays completed');
  assert.equal(tickets['ticket-one'].refresh, undefined);

  await doc('ticket-one', 'v2 new contract');
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets v2');
  tickets = await ready();
  assert.equal(tickets['ticket-one'].status, 'planned');
  assert.deepEqual(tickets['ticket-one'].refresh, { since_commit: code1, ticket_path: `docs/plans/${planSetId}/ticket-one.md` });
  // An implemented ticket is not split for its size when only its document changed; an unimplemented one is.
  await writeFile(join(workspace, `docs/specs/${planSetId}/tactical-design.md`), '| AS id | m |\n|---|---|\n| AS-01 | a |\n| AS-02 | b |\n| AS-03 | c |\n| AS-04 | d |\n| AS-05 | e |\n| AS-06 | f |\n');
  const { applicationServiceErrors } = await import('../.harness/src/workflow/tickets-json.mjs');
  const sized = await applicationServiceErrors({ root: workspace, planSetId, tickets: { tickets: [{ id: 'ticket-one', application_services: ['AS-01', 'AS-02', 'AS-03'] }, { id: 'ticket-new', application_services: ['AS-04', 'AS-05', 'AS-06'] }] } });
  assert.deepEqual(sized.map((error) => [error.code, error.id]), [['TICKETS_TOO_LARGE', 'ticket-new']]);
  assert.equal(tickets['ticket-one'].ready, true);
  assert.deepEqual(tickets['ticket-two'].incomplete, ['ticket-one']);
  assert.equal(tickets['ticket-two'].ready, false, 'a dependent waits for the refreshed prerequisite');

  await record('code-one-refresh', 'ticket-one', null, true);
  tickets = await ready();
  assert.equal(tickets['ticket-one'].status, 'completed', 'a refresh run without a commit still refreshes the baseline');
  assert.equal(tickets['ticket-one'].refresh, undefined);
});
