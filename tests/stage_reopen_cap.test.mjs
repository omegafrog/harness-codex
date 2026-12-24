import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearReopenCounts, describeReopenAsk, recordReopen, resolveReopen, staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const done = { status: 'completed', code: 'OK', result_ref: 'runtime/executions/x/result.json' };
// ADR-016 D3c: the handbacks that remain after the merge are to-ticket -> interface and to-ticket/interface -> tactical-design.
const STAGES = ['tactical-design', 'interface'];

async function blockedFixture(t, executionId, gap, findings = null, owner = 'interface') {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const state = { current_stage: 'to-ticket', stages: {} };
  for (const stage of STAGES) state.stages[stage] = { ...done };
  const write = async (id, name, body) => { const path = join(workspace, '.io/runtime/executions', id, name); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, body); };
  const block = async (id, text) => {
    state.stages['to-ticket'] = { execution_id: id, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${id}/result.json` };
    await write(id, 'result.json', JSON.stringify({ owner_stage: owner, dependency_gap: text }));
  };
  await block(executionId, gap);
  if (findings) await write(executionId, 'subagents.jsonl', `${JSON.stringify({ event: 'SubagentStart', agent_type: 'tactical_contract_reviewer', agent_id: 'reviewer-1' })}\n${JSON.stringify({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: 'reviewer-1', result: JSON.stringify({ verdict: 'revise', findings }) })}\n`);
  return { workspace, state, block, reopen: (id, extra = {}) => resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: owner, blockedExecutionId: id, ...extra }) };
}

test('findings for later owners reach the earliest owner and are kept for each later owner re-run', async (t) => {
  const findings = [
    { owner_stage: 'tactical-design', dependency_gap: 'T1 애그리거트 경계 미정' },
    { owner_stage: 'tactical-api', dependency_gap: 'A1 필드 누락' },
    { owner_stage: 'tactical-data', dependency_gap: 'D1 컬럼 누락' },
  ];
  const { reopen } = await blockedFixture(t, 'blocked-1', 'T1 애그리거트 경계 미정', findings, 'tactical-design');
  const plan = await reopen('blocked-1');
  for (const text of ['T1 애그리거트 경계 미정', 'A1 필드 누락', 'D1 컬럼 누락']) assert.match(plan.feedback, new RegExp(text));
  assert.deepEqual(plan.stale.pending_gaps, { interface: ['A1 필드 누락', 'D1 컬럼 누락'] });
  assert.match(staleFeedback('interface', plan.stale), /A1 필드 누락/);
  assert.match(staleFeedback('interface', plan.stale), /D1 컬럼 누락/);
  assert.doesNotMatch(staleFeedback('to-ticket', plan.stale), /Gaps recorded/);
});

test('the third handback of the same stage pair is refused until the user allows it once', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-1', '첫 빈틈');
  recordReopen(state, await reopen('blocked-1'));
  await block('blocked-2', '둘째 빈틈');
  recordReopen(state, await reopen('blocked-2'));
  assert.equal(state.reopen_counts['to-ticket>interface'].count, 2);
  recordReopen(state, { blocked_stage: 'to-ticket', owner_stage: 'interface', blocked_execution_id: 'blocked-2', gap: '둘째 빈틈' });
  assert.equal(state.reopen_counts['to-ticket>interface'].count, 2, 'the same blocked execution is counted once');
  await block('blocked-3', '셋째 빈틈');
  const refused = await reopen('blocked-3').then(() => null, (error) => error);
  assert.equal(refused.explained.code, 'REOPEN_REFUSED');
  assert.match(refused.explained.why, /현재 dependency_gap: 셋째 빈틈/);
  assert.match(refused.explained.why, /같은 오류가 반복됐다는 뜻은 아닙니다/);
  assert.match(refused.explained.why, /첫 빈틈/);
  assert.match(refused.explained.why, /둘째 빈틈/);
  assert.ok(refused.explained.user_decision);
  assert.match(refused.explained.next[0], /--allow-repeated-reopen true/);
  const allowed = await reopen('blocked-3', { allowRepeated: true });
  recordReopen(state, allowed);
  await block('blocked-4', '넷째 빈틈');
  assert.equal((await reopen('blocked-4').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the allowance covers one reopen');
});

test('an existing reopen ask shows the current blocked gap separately from history', () => {
  const old = { summary: '이전 요약', unblock: true, reopen: { owner_stage: 'requirements', why: '이전 dependency_gap: 옛 오류' } };
  const result = { summary: '최신 검토 요약', owner_stage: 'bounded-context', dependency_gap: '이벤트 흐름이 최신 요구사항과 다름' };
  const displayed = describeReopenAsk(old, result);
  assert.match(displayed.summary, /현재 되돌림 사유: 이벤트 흐름/);
  assert.doesNotMatch(displayed.summary, /옛 오류/);
  assert.match(displayed.reopen.why, /옛 오류/);
  assert.match(displayed.instruction, /현재 되돌림 사유와 이전 이력을 구분/);
  assert.equal(describeReopenAsk({ summary: '일반 차단' }, result).summary, '일반 차단');
});

test('the counter is cleared when the blocked stage completes OK', () => {
  const state = {};
  recordReopen(state, { blocked_stage: 'interface', owner_stage: 'tactical-design', blocked_execution_id: 'a', gap: 'g' });
  recordReopen(state, { blocked_stage: 'to-ticket', owner_stage: 'tactical-design', blocked_execution_id: 'b', gap: 'g' });
  clearReopenCounts(state, 'interface');
  assert.deepEqual(Object.keys(state.reopen_counts), ['to-ticket>tactical-design']);
  clearReopenCounts(state, 'to-ticket');
  assert.equal(state.reopen_counts, undefined);
});

const seed = (state, owners) => owners.forEach((owner, i) => recordReopen(state, { blocked_stage: 'to-ticket', owner_stage: owner, blocked_execution_id: `old-${i}`, gap: `${owner} 빈틈 ${i}` }));

test('rotating owners hit the total cap at the fifth reopen; the flag allows exactly one more', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-5', '다섯째 빈틈');
  seed(state, ['tactical-design', 'requirements', 'tactical-design', 'requirements']);
  const refused = await reopen('blocked-5').then(() => null, (error) => error);
  assert.equal(refused.explained.code, 'REOPEN_REFUSED');
  assert.match(refused.explained.why, /tactical-design/);
  assert.match(refused.explained.why, /requirements 빈틈 3/);
  assert.match(refused.explained.user_decision, /1.*2.*3/s);
  assert.match(refused.explained.next[0], /--allow-repeated-reopen true/);
  recordReopen(state, await reopen('blocked-5', { allowRepeated: true }));
  await block('blocked-6', '여섯째 빈틈');
  assert.equal((await reopen('blocked-6').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the allowance covers one reopen');
});

test('fewer than four rounds pass, the pair cap still applies, and clearing resets the total', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-1', '첫 빈틈');
  seed(state, ['tactical-design', 'interface', 'tactical-design']);
  assert.ok(await reopen('blocked-1'), 'the fourth round is allowed');
  clearReopenCounts(state, 'to-ticket');
  assert.equal(state.reopen_counts, undefined);
  recordReopen(state, await reopen('blocked-1'));
  await block('blocked-2', '둘째 빈틈');
  recordReopen(state, await reopen('blocked-2'));
  await block('blocked-3', '셋째 빈틈');
  assert.equal((await reopen('blocked-3').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the pair cap holds');
});

test('an interface handback naming requirements-fix is accepted and counted as requirements', async (t) => {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const id = 'blocked-req';
  const state = { current_stage: 'interface', stages: { requirements: { ...done }, interface: { execution_id: id, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${id}/result.json` } } };
  const path = join(workspace, '.io/runtime/executions', id, 'result.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ owner_stage: 'requirements-fix', dependency_gap: 'AC-14는 CONTEXT.md의 "end-user upload unsupported"와 충돌한다' }));
  const plan = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'requirements-fix', blockedExecutionId: id });
  assert.equal(plan.owner_stage, 'requirements');
  assert.match(plan.feedback, /end-user upload unsupported/);
  recordReopen(state, { blocked_stage: 'interface', owner_stage: 'requirements-fix', blocked_execution_id: id, gap: 'g' });
  assert.equal(state.reopen_counts['interface>requirements'].count, 1);
});

test('stale feedback names requirement ids the requirements result removed or narrowed', async () => {
  const { changedIdsOf } = await import('../.harness/src/workflow/stage-reopen.mjs');
  const stale = { owner_stage: 'requirements-fix', blocked_stage: 'tactical-api', reason: 'user_revision', ...changedIdsOf({ removed_ids: ['INV-41', 'AC-11', 'free text'], narrowed_ids: ['INV-57'] }) };
  assert.match(staleFeedback('tactical-api', stale), /IDs removed from requirements: INV-41, AC-11\./);
  assert.match(staleFeedback('tactical-api', stale), /IDs narrowed in requirements: INV-57\./);
  assert.doesNotMatch(staleFeedback('tactical-api', { ...stale, removed_ids: [], narrowed_ids: [] }), /IDs removed/);
  assert.match(staleFeedback('tactical-api', { ...stale, removed_ids: [], narrowed_ids: [] }), /may list the changed sections and a delta file/);
  assert.doesNotMatch(staleFeedback('tactical-api', stale), /delta file/);
});

test('requirements-fix and gap-review guides carry the scope-cut rules', async () => {
  const { readFile } = await import('node:fs/promises');
  const fix = await readFile(new URL('../.harness/internal-skills/requirements-fix/GUIDE.md', import.meta.url), 'utf8');
  const gap = await readFile(new URL('../.harness/internal-skills/requirements-gap-review/GUIDE.md', import.meta.url), 'utf8');
  assert.match(fix, /removed_ids/);
  assert.match(fix, /범위 축소 일괄 반영/);
  assert.match(gap, /Excluded dependency/);
});
