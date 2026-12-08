import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { biz, rows, table65 } from './support/decision-fixtures.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { recheckRequirementsBeforeApproval, checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { resolveRevision, resolveReplyTarget } from '../.harness/src/workflow/answer-text.mjs';
import { assertRequirementsApproval } from '../.harness/src/workflow/user-inputs.mjs';
import { resolveReopen } from '../.harness/src/workflow/stage-reopen.mjs';
import { findExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { PRE_SPEC_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';

const REQUEST = '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다';
const ITEMS = ['데이터 출처', '표시 항목', '누락·부분 데이터', '빈 상태', '불러오기 실패'];
const BIZ = biz('lookup').replace('- 상태: draft', '- 상태: fixed');
const TABLE_65 = table65(rows('lookup'));
const NONE_66 = '\n### 6.6 빈틈 검토\n\n없음 — 검토자가 실행됐고 남은 추측이 없다\n';
// bounded-context legitimately adds the fixed status and the `### 1.1` context table; neither may fail the requirements-fix rules.
const CONTEXTS = '\n### 1.1 바운디드 컨텍스트\n\n| BC | 이름 | 책임 | 소유 규칙·데이터 | BIZ |\n|---|---|---|---|---|\n| BC-01 | 주문 | 주문 내역 조회 | INV-01 | BIZ-01 |\n';
const document = ({ gaps = NONE_66, display = TABLE_65, biz = BIZ } = {}) => `# 요구사항 명세\n\n- 상태: fixed\n\n## 1. 서브도메인\n${CONTEXTS}\n## 2. 업무\n\n${biz}\n## 6. 공통\n\n### 6.1 범위·비목표\n\n- 포함: 주문 내역 조회\n${display}${gaps}`;
const OLD = document({ gaps: '', display: '' }).replace('EX-01 내역을 불러오지 못하면 불러오지 못했다는 안내를 보인다', 'EX-01 그런 동작은 제공되지 않는다');

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE')));
const run = (workspace, script, args) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8', env: cleanEnv() });
const DONE = (id) => ({ status: 'completed', code: 'OK', execution_id: `${id}-1`, result_ref: `runtime/executions/${id}-1/result.json`, finished_at: '2026-01-01T00:00:00.000Z' });

// A workflow waiting for the requirements approval: requirements completed, domain-model never started.
async function waiting(t, text) {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, planSetId } = flow;
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const id of PRE_SPEC_STAGES.slice(0, PRE_SPEC_STAGES.indexOf('requirements'))) {
    state.stages[id] = DONE(id);
    await mkdir(join(workspace, `.io/runtime/executions/${id}-1`), { recursive: true });
    await writeFile(join(workspace, `.io/runtime/executions/${id}-1/result.json`), JSON.stringify({ status: 'completed', code: 'OK', summary: id }));
  }
  state.current_stage = 'requirements';
  state.stages['workflow-compose'].plan_set_id = planSetId;
  // requirements-1 gets a real prepared input (a relaunch reads it), then is recorded as completed.
  delete state.stages.requirements;
  await writeFile(statePath, JSON.stringify(state));
  const launched = run(workspace, 'harness-native-stage.mjs', ['launch', '--stage-id', 'requirements']);
  const execution = JSON.parse(launched.stdout || '{}').execution_id;
  assert.ok(execution, launched.stdout + launched.stderr);
  const prepared = JSON.parse(await readFile(statePath, 'utf8'));
  Object.assign(state, prepared, { stages: { ...prepared.stages, requirements: { ...DONE('requirements'), execution_id: execution, result_ref: `runtime/executions/${execution}/result.json` } } });
  await writeFile(join(workspace, `.io/runtime/executions/${execution}/result.json`), JSON.stringify({ schema_version: 1, execution_id: execution, skill: 'requirements', status: 'completed', code: 'OK', summary: 'requirements', artifacts: [], questions: [], review_request: null }));
  await writeFile(join(workspace, `.io/runtime/executions/${execution}/return.json`), JSON.stringify({ schema_version: 1, execution_id: execution, skill: 'requirements', status: 'completed', code: 'OK', result_ref: `runtime/executions/${execution}/result.json` }));
  await writeFile(statePath, JSON.stringify(state));
  const write = (body) => mkdir(join(workspace, `docs/specs/${planSetId}`), { recursive: true }).then(() => writeFile(join(workspace, `docs/specs/${planSetId}/requirements.md`), body));
  await write(text);
  return { ...flow, state, statePath, write };
}

test('the gate accepts a document that bounded-context altered legitimately and refuses one fixed under older rules', () => {
  const check = (requirements, analysis = null) => checkRequirementsDocument({ requirements, stage: 'requirements-fix', complete: true, analysis }).errors.map(({ code }) => code);
  assert.deepEqual(check(document()), [], 'fixed status and the 1.1 table pass');
  assert.deepEqual([...new Set(check(OLD))].sort(), ['DECISION_COVERAGE_INCOMPLETE', 'EXCEPTION_NOT_FAILURE', 'GAP_REVIEW_INCOMPLETE']);
  assert.deepEqual(check(OLD.replace('## 2. 업무', '## 2. 이벤트 흐름')), [], 'an unnumbered document is exempt');
  assert.deepEqual(check(document({ gaps: '', display: '' }), '# 분석\n\n- 판정: 생략\n'), [], 'a skipped analysis is exempt');
});

test('a deficient fixed document: the approval is not recorded and every route points to harness.mjs next', async (t) => {
  const flow = await waiting(t, OLD);
  const { workspace, state } = flow;
  const verdict = recheckRequirementsBeforeApproval({ root: workspace, state });
  assert.equal(verdict.applies, true);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.owner_stage, 'requirements');
  assert.equal(verdict.blocked_execution_id, state.stages.requirements.execution_id);
  assert.equal(verdict.reopen_args, undefined, 'there is no earlier stage to reopen');
  assert.match(verdict.notice_ko, /다시/);

  // The reply route: an approval becomes the recheck relaunch of requirements, never domain-model.
  const target = resolveReplyTarget(workspace, '승인합니다', { intent: 'approve' });
  assert.equal(target.stageId, 'requirements');
  assert.equal(target.args[0], '--stage-id');
  assert.equal(target.args[1], 'requirements');
  assert.ok(target.args.includes('--feedback'));
  assert.ok(!target.args.includes('--reopen-for'));
  assert.equal(target.approval, undefined);
  assert.equal(target.reopen, 'requirements');
  // A change request is still a user revision of its owner, untouched by the recheck.
  assert.equal(resolveRevision(workspace, '신고 규칙 문구를 바꿔 주세요', 'requirements').args.includes('--user-revision'), true);

  // The direct route: the approval launch is refused, nothing is recorded, and the next step is harness.mjs next only.
  const refusal = await assertRequirementsApproval({ root: workspace, state, stage: 'domain-model', planSetId: flow.planSetId, approval: { execution_id: state.stages.requirements.execution_id, answer: '승인합니다' } }).catch((error) => error);
  assert.match(refusal.message, /Requirements recheck required before approval: requirements requirements-[0-9a-f-]+/);
  assert.match(refusal.message, /node \.harness\/scripts\/harness\.mjs next/);
  assert.doesNotMatch(refusal.message, /--reopen-for|--stage-id/);
  assert.match(refusal.message, /DECISION_COVERAGE_INCOMPLETE/);
  assert.equal(refusal.approval_search, undefined, 'the reply search never ran: nothing about the approval was recorded');
  const after = JSON.parse(await readFile(flow.statePath, 'utf8'));
  assert.equal(after.stages['domain-model'], undefined, 'domain-model did not start');

  // The resume path offers harness.mjs next, not an approval question or a reopen command.
  const context = JSON.parse(run(workspace, 'harness-context.mjs', []).stdout);
  assert.match(context.next, /harness\.mjs next/);
  assert.doesNotMatch(context.next, /--reopen-for/);
  assert.doesNotMatch(context.next, /Ask whether to approve/);
  assert.doesNotMatch(context.next, /--user-revision true/);
});

test('harness.mjs next marks requirements stale and relaunches it with the recheck errors as feedback; resolveReopen has no recheck route', async (t) => {
  const { workspace, state, statePath } = await waiting(t, OLD);
  const out = JSON.parse(run(workspace, 'harness.mjs', ['next']).stdout);
  assert.equal(out.kind, 'spawn', JSON.stringify(out));
  assert.equal(out.stage_id, 'requirements');
  assert.notEqual(out.execution_id, state.stages.requirements.execution_id);
  const after = JSON.parse(await readFile(statePath, 'utf8'));
  const entry = (after.state || after).stages.requirements;
  assert.equal(entry.status, 'running');
  assert.equal(entry.execution_id, out.execution_id);
  const input = await readFile(join(workspace, (await findExecutionInput(workspace, out.execution_id)).path), 'utf8');
  const { errors } = checkRequirementsDocument({ requirements: OLD, stage: 'requirements-fix', complete: true });
  for (const error of errors) assert.ok(input.includes(JSON.stringify(error.message).slice(1, -1)), error.code);
  assert.match(input, /Requirements recheck/);
  // The old bounded-context → requirements-fix recheck route is gone: a completed requirements is not a blocked stage.
  await assert.rejects(resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'requirements', blockedExecutionId: state.stages.requirements.execution_id }), /Reopen refused/);
});

test('a compliant document: the approval is accepted as before, and the recheck passes again after requirements rewrote it (no loop)', async (t) => {
  const flow = await waiting(t, OLD);
  const { workspace, state } = flow;
  assert.equal(recheckRequirementsBeforeApproval({ root: workspace, state }).ok, false);
  await flow.write(document());
  const again = recheckRequirementsBeforeApproval({ root: workspace, state });
  assert.deepEqual({ applies: again.applies, ok: again.ok }, { applies: true, ok: true });
  assert.deepEqual(resolveReplyTarget(workspace, '승인합니다', { intent: 'approve' }).args, ['--stage-id', 'domain-model', '--requirements-approved', 'true', '--approval-answer', '승인합니다']);
  const context = JSON.parse(run(workspace, 'harness-context.mjs', []).stdout);
  assert.match(context.next, /Ask whether to approve/);
  const out = JSON.parse(run(workspace, 'harness.mjs', ['next']).stdout);
  assert.equal(out.kind, 'ask', 'a passing document is offered for approval, not relaunched');
});

test('a workflow whose domain-model already started or was approved is unaffected', async (t) => {
  const { workspace, state } = await waiting(t, OLD);
  assert.equal(recheckRequirementsBeforeApproval({ root: workspace, state }).applies, true);
  for (const design of [{ status: 'running', execution_id: 'domain-model-1' }, { status: 'failed', code: 'EXECUTION_ERROR', execution_id: 'domain-model-1', requirements_approval: 'requirements-1' }]) {
    const started = { ...state, stages: { ...state.stages, 'domain-model': design } };
    assert.deepEqual(recheckRequirementsBeforeApproval({ root: workspace, state: started }), { applies: false });
  }
  const rewound = { ...state, stages: { ...state.stages, 'domain-model': { status: 'completed', code: 'OK', execution_id: 'domain-model-0', requirements_approval: 'requirements-0', stale: { owner_stage: 'requirements' } } } };
  assert.equal(recheckRequirementsBeforeApproval({ root: workspace, state: rewound }).applies, true, 'a domain-model waiting to re-run does not use up the recheck');
  const stale = { ...state, stages: { ...state.stages, requirements: { ...state.stages.requirements, stale: { owner_stage: 'requirements', reason: 'requirements_recheck' } } } };
  assert.deepEqual(recheckRequirementsBeforeApproval({ root: workspace, state: stale }), { applies: false }, 'a stale result is relaunched, not rechecked again');
  assert.deepEqual(recheckRequirementsBeforeApproval({ root: workspace, state: { ...state, current_stage: 'domain-model' } }), { applies: false });
});
