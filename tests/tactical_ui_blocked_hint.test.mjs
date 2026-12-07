import test from 'node:test';
import assert from 'node:assert/strict';
import { finishNext } from '../.harness/src/workflow/stage-cli.mjs';

test('tactical-ui DEPENDENCY_INCOMPLETE without owner names both ways forward', () => {
  const next = finishNext({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', stageId: 'tactical-ui', executionId: 'tactical-ui-1' });
  assert.match(next, /frontend-design-brief/);
  assert.match(next, /--approval-answer/);
  assert.match(next, /--stage-id tactical-ui[^`]*--feedback|tactical-ui[^\n]*--feedback/);
  assert.match(next, /Korean/);
  assert.doesNotMatch(next, /--reopen-for/);
});

test('tactical-ui block with an owner stage still reopens the owner', () => {
  assert.match(finishNext({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', stageId: 'tactical-ui', executionId: 'x-1', ownerStage: 'tactical-technology' }), /--reopen-for/);
  assert.doesNotMatch(finishNext({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', stageId: 'tactical-ui', executionId: 'x-1', ownerStage: 'frontend-design-brief' }), /--reopen-for/, 'the named brief owner is the handoff, not a reopen');
});

import { awaitsFrontendDesign, frontendDesignCompleted, frontendDesignHandoffNext } from '../.harness/src/workflow/frontend-design-handoff.mjs';

test('the entry summary and finish share one handoff text that forbids relaunch and hand-written briefs', () => {
  const call = (stage, extra = '') => `X ${stage} ${extra}`;
  assert.equal(finishNext({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', stageId: 'tactical-ui', executionId: 'u-1', provider: 'claude-code' }).includes('Do not launch tactical-ui again'), true);
  assert.match(frontendDesignHandoffNext(call), /do not spawn a frontend_designer agent yourself and do not write the design brief by hand/);
  const blocked = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result_ref: 'r.json' };
  assert.equal(awaitsFrontendDesign({ entry: blocked, result: { status: 'blocked' } }), true);
  assert.equal(awaitsFrontendDesign({ entry: blocked, result: { owner_stage: 'frontend-design-brief' } }), true);
  assert.equal(awaitsFrontendDesign({ entry: blocked, result: { owner_stage: 'tactical-technology' } }), false);
  assert.equal(awaitsFrontendDesign({ entry: { ...blocked, stale: true }, result: {} }), false);
  assert.equal(frontendDesignCompleted({ stages: { 'frontend-design-brief': { status: 'completed', code: 'OK', result_ref: 'b.json' } } }), true);
  assert.equal(frontendDesignCompleted({ stages: {} }), false);
});
