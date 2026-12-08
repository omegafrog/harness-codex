import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearReopenCounts, recordReopen, resolveReopen } from '../.harness/src/workflow/stage-reopen.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const done = { status: 'completed', code: 'OK', result_ref: 'runtime/executions/x/result.json' };

async function fixture(t) {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const state = { current_stage: 'to-ticket', stages: {} };
  for (const stage of ['tactical-design', 'interface']) state.stages[stage] = { ...done };
  const block = async (id, text) => {
    state.stages['to-ticket'] = { execution_id: id, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: `runtime/executions/${id}/result.json` };
    const path = join(workspace, '.io/runtime/executions', id, 'result.json');
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify({ owner_stage: 'interface', dependency_gap: text }));
  };
  const reopen = (id, extra = {}) => resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'interface', blockedExecutionId: id, ...extra });
  return { state, block, reopen };
}
// ADR-016 D3c: the technology, API and data parts are one stage, so the handback runs from to-ticket to interface.
const KEY = 'to-ticket>interface';

test('gap ids are stored per handback and old state without them still works', async (t) => {
  const { state, block, reopen } = await fixture(t);
  state.reopen_counts = { [KEY]: { count: 1, executions: ['old'], gaps: ['AS-1 누락'] } };
  await block('b1', 'INV-2 와 BC auth 미정');
  recordReopen(state, await reopen('b1'));
  assert.deepEqual(state.reopen_counts[KEY].gap_ids, [[], ['INV-2', 'BC auth']]);
});

test('a handback naming only ids the owner already closed is refused; the user allowance passes once', async (t) => {
  const { state, block, reopen } = await fixture(t);
  await block('b1', 'AS-1 와 AS-2 누락');
  recordReopen(state, await reopen('b1'));
  await block('b2', 'AS-1 다시 누락');
  const refused = await reopen('b2').then(() => null, (error) => error);
  assert.equal(refused.explained.code, 'REOPEN_REFUSED');
  assert.match(refused.explained.why, /AS-1/);
  assert.ok(refused.explained.user_decision);
  assert.match(refused.explained.next[0], /--allow-repeated-reopen true/);
  assert.ok(await reopen('b2', { allowRepeated: true }));
});

test('a new id, or text without ids, is not refused by the convergence rule', async (t) => {
  const { state, block, reopen } = await fixture(t);
  await block('b1', 'AS-1 누락');
  recordReopen(state, await reopen('b1'));
  await block('b2', 'AS-1 와 AS-3 누락');
  assert.ok(await reopen('b2'));
  await block('b3', '문구만 있는 빈틈');
  assert.ok(await reopen('b3'));
});

test('clearing the blocked stage drops the stored ids', async (t) => {
  const { state, block, reopen } = await fixture(t);
  await block('b1', 'AS-1 누락');
  recordReopen(state, await reopen('b1'));
  clearReopenCounts(state, 'to-ticket');
  assert.equal(state.reopen_counts, undefined);
  await block('b2', 'AS-1 누락');
  assert.ok(await reopen('b2'));
});
