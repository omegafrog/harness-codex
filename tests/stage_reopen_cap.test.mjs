import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearReopenCounts, recordReopen, resolveReopen, staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const done = { status: 'completed', code: 'OK', result_ref: 'runtime/executions/x/result.json' };
const STAGES = ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data'];

async function blockedFixture(t, executionId, gap, findings = null) {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const state = { current_stage: 'tactical-data', stages: {} };
  for (const stage of STAGES.slice(0, 3)) state.stages[stage] = { ...done };
  const write = async (id, name, body) => { const path = join(workspace, '.io/runtime/executions', id, name); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, body); };
  const block = async (id, text) => {
    state.stages['tactical-data'] = { execution_id: id, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${id}/result.json` };
    await write(id, 'result.json', JSON.stringify({ owner_stage: 'tactical-technology', dependency_gap: text }));
  };
  await block(executionId, gap);
  if (findings) await write(executionId, 'subagents.jsonl', `${JSON.stringify({ event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', result: JSON.stringify({ verdict: 'revise', findings }) })}\n`);
  return { workspace, state, block, reopen: (id, extra = {}) => resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'tactical-technology', blockedExecutionId: id, ...extra }) };
}

test('findings for later owners reach the earliest owner and are kept for each later owner re-run', async (t) => {
  const findings = [
    { owner_stage: 'tactical-technology', dependency_gap: 'T1 runtime 미정' },
    { owner_stage: 'tactical-api', dependency_gap: 'A1 필드 누락' },
    { owner_stage: 'tactical-data', dependency_gap: 'D1 컬럼 누락' },
  ];
  const { reopen } = await blockedFixture(t, 'blocked-1', 'T1 runtime 미정', findings);
  const plan = await reopen('blocked-1');
  for (const text of ['T1 runtime 미정', 'A1 필드 누락', 'D1 컬럼 누락']) assert.match(plan.feedback, new RegExp(text));
  assert.deepEqual(plan.stale.pending_gaps, { 'tactical-api': ['A1 필드 누락'], 'tactical-data': ['D1 컬럼 누락'] });
  assert.match(staleFeedback('tactical-api', plan.stale), /A1 필드 누락/);
  assert.doesNotMatch(staleFeedback('tactical-api', plan.stale), /D1 컬럼 누락/);
  assert.doesNotMatch(staleFeedback('tactical-ui', plan.stale), /Gaps recorded/);
});

test('the third handback of the same stage pair is refused until the user allows it once', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-1', '첫 빈틈');
  recordReopen(state, await reopen('blocked-1'));
  await block('blocked-2', '둘째 빈틈');
  recordReopen(state, await reopen('blocked-2'));
  assert.equal(state.reopen_counts['tactical-data>tactical-technology'].count, 2);
  recordReopen(state, { blocked_stage: 'tactical-data', owner_stage: 'tactical-technology', blocked_execution_id: 'blocked-2', gap: '둘째 빈틈' });
  assert.equal(state.reopen_counts['tactical-data>tactical-technology'].count, 2, 'the same blocked execution is counted once');
  await block('blocked-3', '셋째 빈틈');
  const refused = await reopen('blocked-3').then(() => null, (error) => error);
  assert.equal(refused.explained.code, 'REOPEN_REFUSED');
  assert.match(refused.explained.why, /반복해서/);
  assert.match(refused.explained.why, /첫 빈틈/);
  assert.match(refused.explained.why, /둘째 빈틈/);
  assert.ok(refused.explained.user_decision);
  assert.match(refused.explained.next[0], /--allow-repeated-reopen true/);
  const allowed = await reopen('blocked-3', { allowRepeated: true });
  recordReopen(state, allowed);
  await block('blocked-4', '넷째 빈틈');
  assert.equal((await reopen('blocked-4').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the allowance covers one reopen');
});

test('the counter is cleared when the blocked stage completes OK', () => {
  const state = {};
  recordReopen(state, { blocked_stage: 'tactical-data', owner_stage: 'tactical-api', blocked_execution_id: 'a', gap: 'g' });
  recordReopen(state, { blocked_stage: 'to-ticket', owner_stage: 'tactical-api', blocked_execution_id: 'b', gap: 'g' });
  clearReopenCounts(state, 'tactical-data');
  assert.deepEqual(Object.keys(state.reopen_counts), ['to-ticket>tactical-api']);
  clearReopenCounts(state, 'to-ticket');
  assert.equal(state.reopen_counts, undefined);
});

const seed = (state, owners) => owners.forEach((owner, i) => recordReopen(state, { blocked_stage: 'tactical-data', owner_stage: owner, blocked_execution_id: `old-${i}`, gap: `${owner} 빈틈 ${i}` }));

test('rotating owners hit the total cap at the fifth reopen; the flag allows exactly one more', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-5', '다섯째 빈틈');
  seed(state, ['tactical-ui', 'tactical-api', 'tactical-ui', 'tactical-api']);
  const refused = await reopen('blocked-5').then(() => null, (error) => error);
  assert.equal(refused.explained.code, 'REOPEN_REFUSED');
  assert.match(refused.explained.why, /tactical-ui/);
  assert.match(refused.explained.why, /tactical-api 빈틈 3/);
  assert.match(refused.explained.user_decision, /1.*2.*3/s);
  assert.match(refused.explained.next[0], /--allow-repeated-reopen true/);
  recordReopen(state, await reopen('blocked-5', { allowRepeated: true }));
  await block('blocked-6', '여섯째 빈틈');
  assert.equal((await reopen('blocked-6').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the allowance covers one reopen');
});

test('fewer than four rounds pass, the pair cap still applies, and clearing resets the total', async (t) => {
  const { state, block, reopen } = await blockedFixture(t, 'blocked-1', '첫 빈틈');
  seed(state, ['tactical-ui', 'tactical-api', 'tactical-ui']);
  assert.ok(await reopen('blocked-1'), 'the fourth round is allowed');
  clearReopenCounts(state, 'tactical-data');
  assert.equal(state.reopen_counts, undefined);
  recordReopen(state, await reopen('blocked-1'));
  await block('blocked-2', '둘째 빈틈');
  recordReopen(state, await reopen('blocked-2'));
  await block('blocked-3', '셋째 빈틈');
  assert.equal((await reopen('blocked-3').catch((error) => error)).explained?.code, 'REOPEN_REFUSED', 'the pair cap holds');
});

test('a tactical-data handback naming requirements-fix is accepted and counted as requirements', async (t) => {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const id = 'blocked-req';
  const state = { current_stage: 'tactical-data', stages: { requirements: { ...done }, 'tactical-data': { execution_id: id, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${id}/result.json` } } };
  const path = join(workspace, '.io/runtime/executions', id, 'result.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ owner_stage: 'requirements-fix', dependency_gap: 'AC-14는 CONTEXT.md의 "end-user upload unsupported"와 충돌한다' }));
  const plan = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'requirements-fix', blockedExecutionId: id });
  assert.equal(plan.owner_stage, 'requirements');
  assert.match(plan.feedback, /end-user upload unsupported/);
  recordReopen(state, { blocked_stage: 'tactical-data', owner_stage: 'requirements-fix', blocked_execution_id: id, gap: 'g' });
  assert.equal(state.reopen_counts['tactical-data>requirements'].count, 1);
});

test('stale feedback names requirement ids the requirements result removed or narrowed', async () => {
  const { changedIdsOf } = await import('../.harness/src/workflow/stage-reopen.mjs');
  const stale = { owner_stage: 'requirements-fix', blocked_stage: 'tactical-api', reason: 'user_revision', ...changedIdsOf({ removed_ids: ['INV-41', 'AC-11', 'free text'], narrowed_ids: ['INV-57'] }) };
  assert.match(staleFeedback('tactical-api', stale), /IDs removed from requirements: INV-41, AC-11\./);
  assert.match(staleFeedback('tactical-api', stale), /IDs narrowed in requirements: INV-57\./);
  assert.doesNotMatch(staleFeedback('tactical-api', { ...stale, removed_ids: [], narrowed_ids: [] }), /IDs removed/);
});

test('requirements-fix and gap-review guides carry the scope-cut rules', async () => {
  const { readFile } = await import('node:fs/promises');
  const fix = await readFile(new URL('../.harness/internal-skills/requirements-fix/GUIDE.md', import.meta.url), 'utf8');
  const gap = await readFile(new URL('../.harness/internal-skills/requirements-gap-review/GUIDE.md', import.meta.url), 'utf8');
  assert.match(fix, /removed_ids/);
  assert.match(fix, /범위 축소 일괄 반영/);
  assert.match(gap, /Excluded dependency/);
});
