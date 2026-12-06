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
});
