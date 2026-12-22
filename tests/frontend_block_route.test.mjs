import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decideFrontendBlock, MAX_VISUAL_CORRECTIONS } from '../.harness/src/workflow/frontend-ticket-route.mjs';
import { ownerStageChoices, resolveReopen } from '../.harness/src/workflow/stage-reopen.mjs';
import { recordDeferredGap } from '../.harness/src/workflow/deferred-design-gaps.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const designOwners = ownerStageChoices('tactical-code');
const base = { result: { owner_stage: 'interface' }, blockedHadCode: false, codeNow: false, retried: false, designOwners };

test('retries once when the blocked input lacked provider code that exists now', () => {
  assert.deepEqual(decideFrontendBlock({ ...base, codeNow: true }), { kind: 'retry' });
});

test('a second retry is not made; the named design owner is reopened instead', () => {
  assert.deepEqual(decideFrontendBlock({ ...base, codeNow: true, retried: true }), { kind: 'reopen', owner: 'interface' });
  assert.deepEqual(decideFrontendBlock({ ...base, codeNow: true, blockedHadCode: true }), { kind: 'reopen', owner: 'interface' });
});

test('reopens the design owner when there is no new code, and returns null for a non-design owner', () => {
  assert.equal(decideFrontendBlock(base).kind, 'reopen');
  assert.equal(decideFrontendBlock({ ...base, result: { owner_stage: 'tactical-code' } }), null);
  assert.equal(decideFrontendBlock({ ...base, result: {} }), null);
});

test('a blocked visual review owned by frontend-implementation is corrected up to the cap', () => {
  const review = { ...base, stageId: 'frontend-visual-review' };
  assert.equal(MAX_VISUAL_CORRECTIONS, 3);
  assert.deepEqual(decideFrontendBlock({ ...review, result: { owner_stage: 'frontend-implementation' }, corrections: 2 }), { kind: 'correct' });
  assert.deepEqual(decideFrontendBlock({ ...review, result: {}, corrections: 0 }), { kind: 'correct' });
  assert.equal(decideFrontendBlock({ ...review, result: { owner_stage: 'frontend-implementation' }, corrections: 3 }), null);
  assert.equal(decideFrontendBlock({ ...base, stageId: 'frontend-implementation', result: { owner_stage: 'frontend-implementation' } }), null);
});

test('resolveReopen treats a deferred frontend execution as the synthetic tactical-code block', async (t) => {
  const { workspace } = await consumerWorkflow(t, '커뮤니티 로그아웃과 현재 세션 조회 기능을 구현한다');
  const ref = 'runtime/executions/f1/result.json';
  await mkdir(join(workspace, '.io/runtime/executions/f1'), { recursive: true });
  await writeFile(join(workspace, '.io', ref), JSON.stringify({ owner_stage: 'interface', dependency_gap: 'field names open' }));
  const done = { status: 'completed', code: 'OK', result_ref: 'runtime/executions/x/result.json' };
  const state = { current_stage: 'frontend-implementation', stages: { 'tactical-design': { ...done }, interface: { ...done },
    'frontend-implementation': { execution_id: 'f1', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: ref } } };
  recordDeferredGap(workspace, 'ps-1', { plan_id: 'T-1', owner_stage: 'interface', gap: 'field names open', execution_id: 'f1', result_ref: ref });
  const plan = await resolveReopen({ root: workspace, session: join(workspace, '.io'), state, ownerStage: 'interface', blockedExecutionId: 'f1' });
  assert.equal(plan.blocked_stage, 'tactical-code');
  assert.equal(plan.owner_stage, 'interface');
});
