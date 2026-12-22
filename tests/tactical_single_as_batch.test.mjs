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


async function seed(t, { frontend = false } = {}) {
  const flow = await prepareWorkflow(t);
  const { workspace, planSetId, treeGit, statePath } = flow;
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of ['interface', 'to-ticket']) state.stages[stage] = { status: 'completed', code: 'OK', execution_id: `seeded-${stage}`, finished_at: new Date(0).toISOString(), result_ref: `runtime/executions/${stage}/result.json` };
  state.stages['to-ticket'].publication = { status: 'completed', to_ticket_execution_id: 'seeded-to-ticket' };
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n');
  const plans = `docs/plans/${planSetId}`;
  await mkdir(join(workspace, plans), { recursive: true });
  const first = TICKET('방문자 확인', '인증', 'BIZ-01', 'INV-01');
  await writeFile(join(workspace, plans, 'plans.md'), INDEX);
  await writeFile(join(workspace, plans, 'auth-visitor-check.md'), frontend ? first.replace('status: planned', 'status: planned\nfrontend: true') : first);
  await writeFile(join(workspace, plans, 'post-write.md'), TICKET('게시글 작성', '커뮤니티', 'BIZ-02', 'INV-02', 'auth-visitor-check'));
  treeGit('add', 'docs');
  treeGit('commit', '-qm', 'tickets fixture');
  return flow;
}

test('an ordinary single ticket runs as a batch of one with a ticket worktree and the implementer binding', async (t) => {
  const flow = await seed(t);
  const begun = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  const { context } = begun.prepared.input;
  assert.deepEqual(context.plan_ids, ['auth-visitor-check']);
  assert.deepEqual(Object.keys(context.ticket_worktrees), ['auth-visitor-check']);
  assert.ok(context.ticket_implementer_binding?.model);
  await flow.submitStage(begun, { files: { 'src/auth.mjs': 'export const visitor = () => 1;\n' }, commit_request: { message: 'auth', paths: ['src/auth.mjs'] } });
  const done = flow.finishStage(begun);
  assert.equal(JSON.parse(done.stdout).status, 'completed', done.stdout);
});

test('a frontend ticket is not turned into a batch: it still waits for its visual review order', async (t) => {
  const flow = await seed(t, { frontend: true });
  const run = spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', '--stage-id', 'tactical-code', '--plan', 'auth-visitor-check'], { cwd: flow.workspace, encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout + run.stderr, /FRONTEND_ORDER/);
});

// `receive` answers while the worker can still work; `finish` would only find the same after it ended.
test('a tactical-code worker that gives up or leaves items open is sent back at receive, and an accepted open item reopens the ticket', async (t) => {
  const flow = await seed(t);
  const { workspace, planSetId } = flow;
  const begun = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  const id = begun.prepared.input.execution_id;
  // Files another ticket left in the shared workspace before this execution; the first attempt of this ticket did not see them.
  for (const name of ['other', 'touched']) await writeFile(join(workspace, `src-${name}.mjs`), 'export const other = 1;\n');
  const { snapshotStageDocuments } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/stage-document-ownership.mjs')).href);
  snapshotStageDocuments(workspace, join(workspace, '.io/runtime/executions', id, 'document-baseline.json'));
  const envelope = (status, code, extra = {}) => ({ schema_version: 1, skill: 'tactical-code', status, code, result: { schema_version: 1, skill: 'tactical-code', status, code, summary: 's', artifacts: [], questions: [], review_request: null, commit_request: null, owner_stage: null, dependency_gap: null, completed_plan_ids: [], ...extra } });
  const receive = (value) => {
    const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'receive', '--execution-id', id, '--agent-id', `${begun.prepared.input.execution_id}-agent`], { cwd: workspace, encoding: 'utf8', input: JSON.stringify(value) });
    return { status: run.status, out: JSON.parse(run.stdout || JSON.stringify({ stderr: run.stderr })) };
  };
  const output = join(workspace, '.io/runtime/executions', id, 'output.json');
  const quit = receive(envelope('failed', 'EXECUTION_ERROR'));
  assert.equal(quit.status, 1, JSON.stringify(quit.out));
  assert.equal(quit.out.gate, 'ticket_own_work_check');
  const ownGap = receive(envelope('blocked', 'DEPENDENCY_INCOMPLETE', { owner_stage: 'tactical-code', owner_ticket: null, dependency_gap: 'AS-13 is not implemented yet' }));
  assert.equal(ownGap.status, 1, JSON.stringify(ownGap.out));
  assert.match(ownGap.out.why, /own work/);
  assert.equal(receive(envelope('blocked', 'DEPENDENCY_INCOMPLETE', { owner_stage: null, owner_ticket: 'auth-visitor-check', dependency_gap: 'rest' })).status, 1, 'its own ticket is no blocker');
  assert.equal(receive(envelope('blocked', 'DEPENDENCY_INCOMPLETE', { owner_stage: 'interface' })).status, 1, 'a gap without a description');
  const noEnvironment = receive(envelope('blocked', 'ENVIRONMENT_UNAVAILABLE'));
  assert.equal(noEnvironment.status, 1, JSON.stringify(noEnvironment.out));
  assert.equal(noEnvironment.out.gate, 'environment_evidence_check');
  assert.equal(existsSync(output), false);

  const worktree = begun.prepared.input.context.ticket_worktrees['auth-visitor-check'];
  await mkdir(join(worktree, 'src'), { recursive: true });
  await writeFile(join(worktree, 'src/auth.mjs'), 'export const visitor = () => 1;\n');
  await mkdir(join(worktree, 'test'), { recursive: true });
  await writeFile(join(worktree, 'test/BIZ-01.test.mjs'), "test('규칙을 지킨다', () => {});\n");
  await writeFile(join(worktree, 'test/boundary.test.mjs'), "test('b', () => {});\n");
  const integrated = JSON.parse(spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-ticket-integrate.mjs'), '--root', workspace, '--worktree', worktree], { cwd: workspace, encoding: 'utf8' }).stdout);
  assert.equal(integrated.status, 'integrated');
  const claim = { completed_plan_ids: ['auth-visitor-check'], commit_request: { message: 'auth', paths: integrated.paths } };
  const open = receive(envelope('completed', 'OK', { ...claim, ticket_progress: [{ ticket: 'auth-visitor-check', item: 'test:tests/x.py', state: 'remaining', files: [] }] }));
  assert.equal(open.status, 1, JSON.stringify(open.out));
  assert.equal(open.out.gate, 'ticket_checklist_check');
  assert.match(open.out.why, /tests\/x\.py/);
  assert.equal(existsSync(join(workspace, '.io/runtime/tickets', planSetId, 'auth-visitor-check.json')), false, 'receive only judges');

  const short = receive(envelope('completed', 'OK', { ...claim, commit_request: { message: 'auth', paths: integrated.paths.slice(1) } }));
  assert.equal(short.status, 1, JSON.stringify(short.out));
  assert.equal(short.out.gate, 'ticket_batch_check');

  await writeFile(join(workspace, 'src/extra.mjs'), 'export const extra = 1;\n');
  const forgotten = receive(envelope('completed', 'OK', claim));
  assert.equal(forgotten.out.gate, 'commit_request_completeness_check', JSON.stringify(forgotten.out));
  await rm(join(workspace, 'src/extra.mjs'));
  assert.doesNotMatch(forgotten.out.why, /src-other|src-touched/);
  await writeFile(join(workspace, 'src-touched.mjs'), 'export const other = 2;\n');
  const touched = receive(envelope('completed', 'OK', claim));
  assert.equal(touched.out.gate, 'commit_request_completeness_check', JSON.stringify(touched.out));
  assert.match(touched.out.why, /src-touched/);
  assert.doesNotMatch(touched.out.why, /src-other/);
  await rm(join(workspace, 'src-touched.mjs'));

  const good = receive(envelope('completed', 'OK', { ...claim, test_runs: [{ command: 'node --test', outcome: 'passed' }] }));
  assert.equal(good.status, 0, JSON.stringify(good.out));
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/test-commands.json'), 'utf8'))[0].command, 'node --test');
  assert.equal(JSON.parse(flow.finishStage(begun).stdout).status, 'completed');
  assert.equal(flow.treeGit('status', '--porcelain', '--', 'src-other.mjs').trim(), '?? src-other.mjs', 'the leftover stays uncommitted');

  // A run accepted before this rule existed: its own open item reopens the ticket without a change of its document.
  const { ticketReadiness } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  const of = async () => (await ticketReadiness({ root: workspace, planSetId })).find((ticket) => ticket.plan_id === 'auth-visitor-check');
  assert.equal((await of()).status, 'completed');
  const resultPath = join(workspace, '.io/runtime/executions', id, 'result.json');
  const saved = JSON.parse(await readFile(resultPath, 'utf8'));
  await writeFile(resultPath, JSON.stringify({ ...saved, ticket_progress: [{ ticket: 'auth-visitor-check', item: 'test:tests/x.py', state: 'remaining', files: [] }] }));
  const reopened = await of();
  assert.equal(reopened.refresh?.unfinished, true, JSON.stringify(reopened));
  assert.equal(reopened.ready, true);
});

test('a handback to a completed ticket needs an independent review of every finding, read from the helper itself', async (t) => {
  const flow = await seed(t);
  const { workspace, planSetId } = flow;
  const ticket = join(workspace, 'docs/plans', planSetId, 'auth-visitor-check.md');
  await writeFile(ticket, `${await readFile(ticket, 'utf8')}\nVisitorContract\n`);
  flow.treeGit('add', 'docs'); flow.treeGit('commit', '-qm', 'contract');
  const first = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  await flow.submitStage(first, { files: { 'src/auth.mjs': 'export const visitor = () => 1; // VisitorContract\n' }, commit_request: { message: 'auth', paths: ['src/auth.mjs'] } });
  assert.equal(JSON.parse(flow.finishStage(first).stdout).status, 'completed');
  const begun = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
  const id = begun.prepared.input.execution_id;
  assert.deepEqual(begun.prepared.input.context.plan_ids, ['post-write']);
  const directory = join(workspace, '.io/runtime/executions', id);
  const receive = (dependency_gap) => {
    const result = { schema_version: 1, skill: 'tactical-code', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: 's', artifacts: [], questions: [], review_request: null, commit_request: null, owner_stage: 'tactical-code', owner_ticket: 'auth-visitor-check', missing_contracts: ['VisitorContract'], dependency_gap, completed_plan_ids: [] };
    const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'receive', '--execution-id', id, '--agent-id', `${id}-agent`], { cwd: workspace, encoding: 'utf8', input: JSON.stringify({ schema_version: 1, skill: 'tactical-code', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result }) });
    return { status: run.status, out: JSON.parse(run.stdout || JSON.stringify({ stderr: run.stderr })) };
  };
  const { findingKey } = await import('../.harness/src/workflow/handback-review.mjs');
  const wrong = 'A guest may write.', right = 'VisitorContract is missing.', talk = 'Finish the contract.';
  const key = (text) => findingKey('auth-visitor-check', text);
  const answer = async (list, agent_type = 'code_researcher') => writeFile(join(directory, 'subagents.jsonl'), `${await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => '')}${JSON.stringify({ event: 'SubagentStop', agent_type, result: JSON.stringify({ handback_review: list }) })}\n`);
  const document = `docs/plans/${planSetId}/auth-visitor-check.md`, quote = '위 표의 테스트가 통과한다.';

  const asked = receive(`${wrong} ${right} ${talk}`);
  assert.equal(asked.status, 1, JSON.stringify(asked.out));
  assert.equal(asked.out.gate, 'handback_review_check');
  const assignment = await readFile(join(directory, 'handback-review.md'), 'utf8');
  for (const text of [wrong, right, talk]) assert.ok(assignment.includes(key(text)) && assignment.includes(text));
  // Neither the implementer nor a quote that is not in the document settles anything.
  await answer([{ key: key(right), verdict: 'confirmed', document, quote }], 'ticket_implementer');
  await answer([{ key: key(wrong), verdict: 'refuted', document, quote, reason: 'INV-01' }, { key: key(right), verdict: 'confirmed', document, quote: 'this sentence is invented' }, { key: key(talk), verdict: 'not_a_finding' }]);
  const invented = receive(`${wrong} ${right} ${talk}`);
  assert.match(invented.out.why, new RegExp(key(right)));
  assert.doesNotMatch(invented.out.why, new RegExp(key(wrong)));
  await answer([{ key: key(right), verdict: 'confirmed', document, quote }]);
  const refuted = receive(`${wrong} ${right} ${talk}`);
  assert.equal(refuted.status, 1);
  assert.match(refuted.out.why, /refuted "A guest may write\."/);
  assert.equal(receive(talk).status, 1, 'no defect is left to hand back');
  const accepted = receive(`${right} ${talk}`);
  assert.equal(accepted.status, 0, JSON.stringify(accepted.out));
  assert.equal(JSON.parse(flow.finishStage(begun).stdout).status, 'blocked');

  // The owner gets the confirmed finding with its sentence; a failed run must say why a finding is still open.
  const rerun = await flow.beginStage('tactical-code', { extraArgs: ['--reopen-for', id] });
  const { context, execution_id } = rerun.prepared.input;
  const findings = context.handback_findings['auth-visitor-check'];
  assert.deepEqual(findings.map(({ text, document: at, quote: said }) => ({ text, at, said })), [{ text: right, at: document, said: quote }]);
  assert.ok((await readFile(context.ticket_handoffs['auth-visitor-check'], 'utf8')).includes(`(${document}: "${quote}")`));
  const { unexplainedFindings } = await import('../.harness/src/workflow/handback-gaps.mjs');
  const failed = (notes) => ({ status: 'failed', result: { ticket_progress: [{ ticket: 'auth-visitor-check', item: 'gap:1', state: 'remaining', files: [], ...(notes ? { notes } : {}) }] } });
  assert.equal(unexplainedFindings({ input: rerun.prepared.input, raw: failed() }).length, 1);
  assert.equal(unexplainedFindings({ input: rerun.prepared.input, raw: failed('the schema is missing') }).length, 0);
  assert.ok(execution_id);
});

test('a ticket deferred to a completed ticket is reviewed the same way, and a confirmed finding resumes that ticket first', async (t) => {
  const flow = await seed(t);
  const { workspace, planSetId } = flow;
  const first = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  await flow.submitStage(first, { files: { 'src/auth.mjs': 'export const visitor = () => 1;\n' }, commit_request: { message: 'auth', paths: ['src/auth.mjs'] } });
  assert.equal(JSON.parse(flow.finishStage(first).stdout).status, 'completed');
  const begun = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'post-write'] });
  const input = begun.prepared.input;
  const directory = join(workspace, '.io/runtime/executions', input.execution_id);
  const review = await import(pathToFileURL(join(workspace, '.harness/src/workflow/handback-review.mjs')).href);
  const right = 'The public copy lacks the visitor role.', wrong = 'A guest may write.';
  const raw = (gap, owner = 'auth-visitor-check') => ({ status: 'completed', code: 'OK', result: { completed_plan_ids: [], deferred_tickets: [{ ticket: 'post-write', owner_ticket: owner, dependency_gap: gap }] } });
  assert.equal(await review.handbackReviewRejection({ root: workspace, input, raw: raw(right, 'post-write') }), null, 'a deferral inside the batch hands nothing back');
  const asked = await review.handbackReviewRejection({ root: workspace, input, raw: raw(`${right} ${wrong}`) });
  assert.equal(asked?.gate, 'handback_review_check');
  const document = `docs/plans/${planSetId}/auth-visitor-check.md`, quote = '위 표의 테스트가 통과한다.';
  const key = (text) => review.findingKey('auth-visitor-check', text);
  await writeFile(join(directory, 'subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'code_researcher', result: JSON.stringify({ handback_review: [{ key: key(right), verdict: 'confirmed', document, quote }, { key: key(wrong), verdict: 'refuted', document, quote }] }) })}\n`);
  assert.match((await review.handbackReviewRejection({ root: workspace, input, raw: raw(`${right} ${wrong}`) })).instruction, /deferred_tickets/);
  assert.equal(await review.handbackReviewRejection({ root: workspace, input, raw: raw(right) }), null);
  assert.deepEqual(await review.queueDeferredHandbacks({ root: workspace, input, raw: raw(right) }), [{ ticket: 'post-write', owner_ticket: 'auth-visitor-check', gap: right }]);
  const { assertTicketStartable } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  await assert.rejects(assertTicketStartable({ root: workspace, planSetId, planId: 'post-write' }), /prerequisite ticket auth-visitor-check is completed but its code lacks 1 of 1 promised symbols \(The public copy lacks the visitor role\.\)/);
  // The owner run that follows shows the gap to its implementer, not only to the batch worker in the stage feedback.
  spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'fail', '--execution-id', input.execution_id, '--reason', 'test ends this run'], { cwd: workspace, encoding: 'utf8' });
  const owner = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check', '--feedback', 'This ticket was completed, but the code a dependent ticket needs from it is missing.'] });
  assert.deepEqual(owner.prepared.input.context.handback_findings['auth-visitor-check'].map(({ text }) => text), [right]);
  assert.ok((await readFile(owner.prepared.input.context.ticket_handoffs['auth-visitor-check'], 'utf8')).includes(right));
});

test('a tactical-code commit keeps the subject Harness finds the ticket by', async () => {
  const { ticketCommitSubject } = await import('../.harness/src/workflow/stage-commit.mjs');
  const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_ids: ['a', 'b'] } };
  assert.equal(ticketCommitSubject(input, { completed_plan_ids: ['b'] }, 'Add the query'), 'tactical-code: ps/b');
  assert.equal(ticketCommitSubject(input, { completed_plan_ids: [] }, 'Partial work'), 'tactical-code: ps/a,b');
  assert.equal(ticketCommitSubject(input, {}, 'tactical-code: ps/a'), 'tactical-code: ps/a');
  assert.equal(ticketCommitSubject({ skill: 'interface', context: {} }, {}, 'Docs'), 'Docs');
});

test('without a helper the handback is accepted as unreviewed instead of blocking for ever', async (t) => {
  const { handbackReviewRejection } = await import('../.harness/src/workflow/handback-review.mjs');
  const root = await mkdtemp(join(tmpdir(), 'handback-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { execution_id: 'tactical-code-e1', context: { plan_set_id: 'ps', plan_ids: ['b'] } };
  const raw = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-code', owner_ticket: 'a', dependency_gap: 'X is missing.' } };
  assert.ok(await handbackReviewRejection({ root, input, raw, spawnFailed: true }), 'the first submission always asks');
  assert.equal(await handbackReviewRejection({ root, input, raw, spawnFailed: true }), null);
  assert.ok(await handbackReviewRejection({ root, input: { ...input, execution_id: 'tactical-code-e2' }, raw, spawnFailed: false }));
  assert.ok(await handbackReviewRejection({ root, input: { ...input, execution_id: 'tactical-code-e2' }, raw, spawnFailed: false }), 'a helper that can start is required');
});

// The retry takes over the earlier worktree with the work in it; a conflict noted before that must not tell the implementer to write it again.
test('a retry that takes over the earlier worktree drops a conflict recorded before', async (t) => {
  const flow = await seed(t);
  const { workspace, planSetId } = flow;
  const ticket = 'auth-visitor-check';
  const begun = await flow.beginStage('tactical-code', { extraArgs: ['--plan', ticket] });
  const id = begun.prepared.input.execution_id;
  const worktree = begun.prepared.input.context.ticket_worktrees[ticket];
  await mkdir(join(worktree, 'src'), { recursive: true });
  await writeFile(join(worktree, 'src/auth.mjs'), 'export const visitor = () => 1;\n');
  const result = { schema_version: 1, skill: 'tactical-code', status: 'action_required', code: 'IMPLEMENTATION_REVISION_REQUIRED', summary: 's', artifacts: [], questions: [], review_request: null, commit_request: null, owner_stage: null, dependency_gap: null, completed_plan_ids: [] };
  const sent = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'receive', '--execution-id', id, '--agent-id', `${id}-agent`], { cwd: workspace, encoding: 'utf8', input: JSON.stringify({ schema_version: 1, skill: 'tactical-code', status: result.status, code: result.code, result }) });
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);
  flow.finishStage(begun);
  const path = join(workspace, '.io/runtime/tickets', planSetId, `${ticket}.json`);
  const ledger = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(ledger.checkpoint?.commit, JSON.stringify(ledger));
  await writeFile(path, JSON.stringify({ ...ledger, checkpoint_conflicts: ['src/auth.mjs'] }));

  const again = await flow.beginStage('tactical-code', { extraArgs: ['--plan', ticket] });
  const { context } = again.prepared.input;
  assert.equal(await readFile(join(context.ticket_worktrees[ticket], 'src/auth.mjs'), 'utf8'), 'export const visitor = () => 1;\n');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).checkpoint_conflicts, []);
  assert.doesNotMatch(await readFile(context.ticket_handoffs[ticket], 'utf8'), /did not apply/);
});

test('a ticket deferred to a design stage waits for it, and the reopen of that stage reads the record of the deferral', async (t) => {
  const flow = await seed(t);
  const { workspace, planSetId } = flow;
  const doc = join(workspace, 'docs/plans', planSetId, 'post-write.md');
  await writeFile(doc, `${await readFile(doc, 'utf8')}\nPostDraftContract\n`);
  flow.treeGit('add', 'docs'); flow.treeGit('commit', '-qm', 'contract');
  const first = await flow.beginStage('tactical-code', { extraArgs: ['--plan', 'auth-visitor-check'] });
  await flow.submitStage(first, { files: { 'src/auth.mjs': 'export const visitor = () => 1;\n' }, commit_request: { message: 'auth', paths: ['src/auth.mjs'] } });
  assert.equal(JSON.parse(flow.finishStage(first).stdout).status, 'completed');
  const input = first.prepared.input;
  const owners = await import(pathToFileURL(join(workspace, '.harness/src/workflow/deferral-owners.mjs')).href);
  const raw = (entry) => ({ status: 'completed', code: 'OK', result: { completed_plan_ids: ['auth-visitor-check'], deferred_tickets: [{ ticket: 'post-write', owner_stage: 'tactical-design', dependency_gap: 'The draft contract is not designed.', ...entry }] } });
  assert.deepEqual(await owners.recordDesignDeferrals({ root: workspace, input, raw: raw({ missing_contracts: ['NotInTheTicket'] }), session: join(workspace, '.io') }), [], 'a name the ticket does not cite is no design gap');
  const recorded = await owners.recordDesignDeferrals({ root: workspace, input, raw: raw({ missing_contracts: ['PostDraftContract'] }), session: join(workspace, '.io') });
  assert.deepEqual(recorded.map(({ plan_id, owner_stage }) => ({ plan_id, owner_stage })), [{ plan_id: 'post-write', owner_stage: 'tactical-design' }]);
  const { ticketReadiness } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  assert.equal((await ticketReadiness({ root: workspace, planSetId })).find((ticket) => ticket.plan_id === 'post-write').ready, false, 'it waits for the design');
  // The run that deferred it completed; the reopen reads the deferral's own record instead of refusing a completed run.
  const { resolveReopen } = await import(pathToFileURL(join(workspace, '.harness/src/workflow/stage-reopen.mjs')).href);
  const state = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
  assert.equal(state.stages['tactical-code'].execution_id, input.execution_id);
  const plan = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'tactical-design', blockedExecutionId: input.execution_id });
  assert.equal(plan.owner_stage, 'tactical-design');
  assert.equal(plan.gap, 'The draft contract is not designed.');
});
